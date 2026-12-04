import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SemanticAssets } from "./semantic-assets";

let folder = "";

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "nimbus-semantic-assets-"));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const place = (variant: string) => {
  mkdirSync(path.join(folder, "sqlite-vec", variant), { recursive: true });
  writeFileSync(path.join(folder, "sqlite-vec", variant, "vec0.so"), "");
};

const cpu = (arch: string, flags: string) => ({
  arch,
  cpuinfo: () => `processor\t: 0\nflags\t\t: fpu sse2 ${flags}\n`,
});

describe("SemanticAssets.sqliteVec", () => {
  it("loads the AVX2 build only on x86-64 CPUs with AVX2 and FMA", () => {
    place("portable");
    place("x86-64-v3");
    const fast = path.join(folder, "sqlite-vec", "x86-64-v3", "vec0.so");
    const portable = path.join(folder, "sqlite-vec", "portable", "vec0.so");
    expect(SemanticAssets.sqliteVec(folder, cpu("x64", "avx2 fma"))).toBe(fast);
    expect(SemanticAssets.sqliteVec(folder, cpu("x64", "avx2"))).toBe(portable);
    expect(SemanticAssets.sqliteVec(folder, cpu("x64", "avx fma"))).toBe(
      portable,
    );
    expect(SemanticAssets.sqliteVec(folder, cpu("arm64", "avx2 fma"))).toBe(
      portable,
    );
  });

  it("finds nothing where the script has not run", () => {
    expect(SemanticAssets.sqliteVec(folder, cpu("x64", "avx2 fma"))).toBeNull();
  });

  it("finds the model with the id its record gives, and nothing without the record", () => {
    mkdirSync(path.join(folder, "model"));
    for (const name of ["model.onnx", "vocab.txt"])
      writeFileSync(path.join(folder, "model", name), "");
    expect(SemanticAssets.model(folder)).toBeNull();
    writeFileSync(
      path.join(folder, "model", "model.json"),
      JSON.stringify({ id: "repo@revision/model.onnx" }),
    );
    expect(SemanticAssets.model(folder)).toEqual({
      onnx: path.join(folder, "model", "model.onnx"),
      vocab: path.join(folder, "model", "vocab.txt"),
      id: "repo@revision/model.onnx",
    });
  });

  it("reads NIMBUS_SEMANTIC_DIR, else the user's cache folder", () => {
    const saved = {
      dir: process.env.NIMBUS_SEMANTIC_DIR,
      cache: process.env.XDG_CACHE_HOME,
    };
    try {
      process.env.NIMBUS_SEMANTIC_DIR = folder;
      expect(SemanticAssets.dir()).toBe(folder);
      process.env.NIMBUS_SEMANTIC_DIR = "";
      process.env.XDG_CACHE_HOME = "/cache";
      expect(SemanticAssets.dir()).toBe("/cache/nimbus/semantic");
    } finally {
      for (const [key, value] of [
        ["NIMBUS_SEMANTIC_DIR", saved.dir],
        ["XDG_CACHE_HOME", saved.cache],
      ] as const)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });
});

const built = SemanticAssets.sqliteVec();

describe.skipIf(built === null)(
  "the built sqlite-vec (run scripts/semantic-assets.sh)",
  () => {
    it("loads into bun:sqlite and finds nearest vectors among the rows a filter allows, before top-k", () => {
      const db = new Database(":memory:");
      try {
        db.loadExtension(built ?? "");
        expect(
          db.query<{ v: string }, []>("SELECT vec_version() AS v").get()?.v,
        ).toBe("v0.1.9");
        db.run("CREATE VIRTUAL TABLE v USING vec0(embedding float[3])");
        const insert = db.query(
          "INSERT INTO v (rowid, embedding) VALUES (?, ?)",
        );
        insert.run(1, new Float32Array([1, 0, 0]));
        insert.run(2, new Float32Array([0.8, 0.6, 0]));
        insert.run(3, new Float32Array([0, 0, 1]));
        const nearest = (filter: string) =>
          db
            .query<{ rowid: number }, [Float32Array]>(
              `SELECT rowid FROM v WHERE embedding MATCH ? AND k = 1 ${filter}`,
            )
            .all(new Float32Array([1, 0, 0]))
            .map((row) => row.rowid);
        expect(nearest("")).toEqual([1]);
        // A filter applied after top-k would return nothing here.
        expect(nearest("AND rowid IN (2, 3)")).toEqual([2]);
      } finally {
        db.close();
      }
    });
  },
);
