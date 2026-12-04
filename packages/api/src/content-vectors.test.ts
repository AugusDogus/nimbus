import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ContentIndex,
  type ContentFilter,
  type ContentIndexWriter,
  type ContentWrite,
} from "./content-index";
import {
  ContentVectors,
  type ContentVectorsWriter,
  type VectorDoc,
  type VectorModel,
} from "./content-vectors";
import { SemanticAssets } from "./semantic-assets";

const extension = SemanticAssets.sqliteVec();
const model: VectorModel = { id: "test-model", dimensions: 3 };

let directory = "";
let paths = { file: "", contentIndex: "", extension: extension ?? "" };
let content: ContentIndexWriter;
let vectors: ContentVectorsWriter;

let nextIno = 1;
const doc = (filePath: string, text = "words"): ContentWrite => ({
  path: filePath,
  dev: 1,
  ino: nextIno++,
  size: text.length,
  mtimeMs: 1000,
  extractor: 1,
  state: "text",
  text,
});

const unit = (...values: number[]) => {
  const length = Math.hypot(...values);
  return new Float32Array(values.map((value) => value / length));
};

const everywhere: ContentFilter = { root: "", scope: { type: "all" } };

/** Embed every pending file with one passage pointing where `directions` says, by path. */
function embedAll(directions: Record<string, Float32Array>) {
  const pending = vectors.pending(100);
  vectors.write(
    pending.map((each: VectorDoc) => ({
      doc: each,
      type: "chunks" as const,
      chunks: [
        {
          start: 0,
          end: 5,
          vector: directions[each.path] ?? unit(0, 0, 1),
        },
      ],
    })),
  );
  return pending.map((each) => each.path);
}

function nearest(query: Float32Array, filter = everywhere, k = 10) {
  const reader = ContentVectors.openReader(paths, model);
  if (!reader) throw new Error("No vector store");
  try {
    return reader.nearest(query, filter, k);
  } finally {
    reader.close();
  }
}

describe.skipIf(extension === null)(
  "ContentVectors (run scripts/semantic-assets.sh)",
  () => {
    beforeEach(() => {
      directory = mkdtempSync(path.join(tmpdir(), "nimbus-content-vectors-"));
      paths = {
        file: path.join(directory, "content-vectors.db"),
        contentIndex: path.join(directory, "content-index.db"),
        extension: extension ?? "",
      };
      content = ContentIndex.openWriter(paths.contentIndex);
      vectors = ContentVectors.openWriter(paths, model);
    });

    afterEach(() => {
      vectors.close();
      content.close();
      rmSync(directory, { recursive: true, force: true });
    });

    it("creates its file readable by its owner only", () => {
      expect(statSync(paths.file).mode & 0o777).toBe(0o600);
    });

    it("lists files with text that have no vectors yet, and only those", () => {
      content.write([
        doc("a.txt"),
        { ...doc("locked.pdf", ""), state: "encrypted" },
        doc("b.txt"),
      ]);
      expect(vectors.pending(10).map((each) => each.path)).toEqual([
        "a.txt",
        "b.txt",
      ]);
      expect(embedAll({})).toEqual(["a.txt", "b.txt"]);
      expect(vectors.pending(10)).toEqual([]);
      expect(vectors.chunks()).toBe(2);
    });

    it("finds the nearest passages, with their files' paths and similarity", () => {
      content.write([doc("east.txt"), doc("north.txt"), doc("up.txt")]);
      embedAll({
        "east.txt": unit(1, 0, 0),
        "north.txt": unit(0, 1, 0),
        "up.txt": unit(0, 0, 1),
      });
      const found = nearest(unit(1, 0.2, 0), everywhere, 2);
      expect(found.map((hit) => hit.path)).toEqual(["east.txt", "north.txt"]);
      expect(found[0]?.similarity).toBeCloseTo(1 / Math.hypot(1, 0.2), 4);
      expect(found[0]).toMatchObject({ start: 0, end: 5 });
    });

    it("limits passages to the caller's paths before choosing the nearest", () => {
      content.write([
        doc("Alex/plan.txt"),
        doc("Sam/plan.txt"),
        doc("Sam/notes.txt"),
        doc("Shared/notes.txt"),
      ]);
      embedAll({
        "Alex/plan.txt": unit(1, 0, 0),
        "Sam/plan.txt": unit(1, 0.1, 0),
        "Sam/notes.txt": unit(0, 1, 0),
        "Shared/notes.txt": unit(0, 0, 1),
      });
      const sam: ContentFilter = {
        root: "",
        scope: { type: "grants", paths: ["Sam", "Shared"] },
      };
      // The nearest passage of all is Alex's; Sam still gets one result with k = 1.
      expect(nearest(unit(1, 0, 0), sam, 1).map((hit) => hit.path)).toEqual([
        "Sam/plan.txt",
      ]);
      expect(
        nearest(unit(1, 0, 0), { root: "Shared", scope: sam.scope }, 3).map(
          (hit) => hit.path,
        ),
      ).toEqual(["Shared/notes.txt"]);
      expect(
        nearest(unit(1, 0, 0), {
          root: "",
          scope: { type: "grants", paths: [] },
        }),
      ).toEqual([]);
    });

    it("drops a file's passages once it is read again, and embeds it again", () => {
      content.write([doc("plan.txt")]);
      embedAll({ "plan.txt": unit(1, 0, 0) });
      const before = content.get("plan.txt");
      content.write([
        { ...doc("plan.txt", "new words"), ino: before?.ino ?? 0, size: 9 },
      ]);
      expect(nearest(unit(1, 0, 0))).toEqual([]);
      expect(vectors.pending(10).map((each) => each.path)).toEqual([
        "plan.txt",
      ]);
      embedAll({ "plan.txt": unit(0, 1, 0) });
      expect(vectors.chunks()).toBe(1);
      expect(nearest(unit(0, 1, 0)).map((hit) => hit.path)).toEqual([
        "plan.txt",
      ]);
    });

    it("follows a move without embedding again, and forgets removed files", () => {
      content.write([doc("Design/plan.txt"), doc("Budget.txt")]);
      embedAll({
        "Design/plan.txt": unit(1, 0, 0),
        "Budget.txt": unit(0, 1, 0),
      });
      content.relocate("Design", "Archive/Design");
      expect(vectors.pending(10)).toEqual([]);
      expect(nearest(unit(1, 0, 0), everywhere, 1)[0]?.path).toBe(
        "Archive/Design/plan.txt",
      );
      content.remove(["Budget.txt"]);
      expect(nearest(unit(0, 1, 0)).map((hit) => hit.path)).toEqual([
        "Archive/Design/plan.txt",
      ]);
      expect(vectors.prune()).toBe(1);
      expect(vectors.chunks()).toBe(1);
    });

    it("keeps a failure until the file changes", () => {
      content.write([doc("odd.txt")]);
      const [pending] = vectors.pending(10);
      if (!pending) throw new Error("Nothing pending");
      vectors.write([{ doc: pending, type: "failed" }]);
      expect(vectors.pending(10)).toEqual([]);
      content.write([{ ...doc("odd.txt", "changed"), ino: pending.ino }]);
      expect(vectors.pending(10).map((each) => each.path)).toEqual(["odd.txt"]);
    });

    it("empties itself for another model, and answers nothing for a model it does not hold", () => {
      content.write([doc("plan.txt")]);
      embedAll({ "plan.txt": unit(1, 0, 0) });
      const other: VectorModel = { id: "other-model", dimensions: 3 };
      const reader = ContentVectors.openReader(paths, other);
      expect(reader?.nearest(unit(1, 0, 0), everywhere, 5)).toEqual([]);
      reader?.close();
      vectors.close();
      vectors = ContentVectors.openWriter(paths, other);
      expect(vectors.chunks()).toBe(0);
      expect(vectors.pending(10).map((each) => each.path)).toEqual([
        "plan.txt",
      ]);
    });

    it("refuses vectors of the wrong size, storing nothing of the batch", () => {
      content.write([doc("a.txt"), doc("b.txt")]);
      const [a, b] = vectors.pending(10);
      if (!a || !b) throw new Error("Nothing pending");
      expect(() =>
        vectors.write([
          {
            doc: a,
            type: "chunks",
            chunks: [{ start: 0, end: 1, vector: unit(1, 0, 0) }],
          },
          {
            doc: b,
            type: "chunks",
            chunks: [{ start: 0, end: 1, vector: new Float32Array(4) }],
          },
        ]),
      ).toThrow("4 dimensions");
      expect(vectors.chunks()).toBe(0);
    });
  },
);
