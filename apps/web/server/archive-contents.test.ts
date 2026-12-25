import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { ArchiveListing } from "@/lib/file-inspection";
import {
  ArchiveContents,
  ArchiveEntryRefused,
  ArchiveReadFailed,
} from "./archive-contents";

const tools = ["bsdtar", "bsdcat", "prlimit", "gzip", "xz", "zstd", "bzip2"];
const installed = tools.every((tool) => Bun.which(tool) !== null);

const signal = () => new AbortController().signal;

let root = "";
const at = (name: string) => path.join(root, name);

async function opened<T>(
  name: string,
  read: (file: Parameters<typeof ArchiveContents.list>[0]) => Promise<T>,
) {
  const handle = await open(at(name), "r");
  try {
    return await read({ handle, stats: await handle.stat() });
  } finally {
    await handle.close();
  }
}

const listing = (
  name: string,
  format: Parameters<typeof ArchiveContents.list>[2],
) => opened(name, (file) => ArchiveContents.list(file, name, format, signal()));

const shell = async (command: string[], cwd: string) => {
  const child = Bun.spawn(command, { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0)
    throw new Error(
      `${command.join(" ")}: ${await new Response(child.stderr).text()}`,
    );
};

const names = (result: ArchiveListing) =>
  result.type === "entries"
    ? result.entries.map((entry) => entry.name).sort()
    : [];

describe("ArchiveContents.parseLine", () => {
  it("reads escaped names, sizes and unpadded nanoseconds", () => {
    expect(
      ArchiveContents.parseLine(
        "./Design/caf\\303\\251\\040notes.txt time=1700000000.15494110 type=file size=12",
      ),
    ).toEqual({
      name: "Design/café notes.txt",
      type: "file",
      size: 12,
      mtime: 1_700_000_000_015,
    });
    expect(
      ArchiveContents.parseLine("./Photos time=1700000000.0 type=dir"),
    ).toEqual({
      name: "Photos",
      type: "dir",
      size: null,
      mtime: 1_700_000_000_000,
    });
  });

  it("skips comments, the archive's own folder and lines without a type", () => {
    for (const line of ["#mtree", ". type=dir", "/set type=file", "./a size=3"])
      expect(ArchiveContents.parseLine(line)).toBeNull();
  });
});

describe("ArchiveContents.collector", () => {
  const line = (name: string) => `./${name} type=file size=1`;

  it("keeps entries up to the count limit, then is full", () => {
    const collect = ArchiveContents.collector({ entries: 2, nameBytes: 1000 });
    for (const name of ["a", "b", "c"]) collect.take(line(name));
    expect(collect.entries.map((entry) => entry.name)).toEqual(["a", "b"]);
    expect(collect.full()).toBe(true);
  });

  it("keeps names up to their total size in bytes, then is full", () => {
    const collect = ArchiveContents.collector({ entries: 100, nameBytes: 10 });
    // Four bytes each in UTF-8, though two characters long.
    for (const name of ["éé", "éé", "éé"]) collect.take(line(name));
    expect(collect.entries).toHaveLength(2);
    expect(collect.full()).toBe(true);
  });

  it("is not full while names fit", () => {
    const collect = ArchiveContents.collector({ entries: 3, nameBytes: 3 });
    for (const name of ["a", "b", "c"]) collect.take(line(name));
    expect(collect.entries).toHaveLength(3);
    expect(collect.full()).toBe(false);
  });
});

describe.skipIf(!installed)(
  `ArchiveContents (requires ${tools.join(", ")})`,
  () => {
    beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), "nimbus-archive-"));
      const source = at("source");
      await mkdir(path.join(source, "Design"), { recursive: true });
      await writeFile(
        path.join(source, "Design", "notes [draft].txt"),
        "Budget notes\n",
      );
      await writeFile(
        path.join(source, "Photos.bin"),
        new Uint8Array(5000).fill(7),
      );
      const when = new Date("2026-03-04T05:06:07Z");
      await utimes(path.join(source, "Photos.bin"), when, when);
      for (const [name, flags] of [
        ["files.zip", ["--format", "zip"]],
        ["files.tar.gz", ["-z"]],
        ["files.tar.zst", ["--zstd"]],
        ["files.tar.xz", ["-J"]],
        ["files.7z", ["--format", "7zip"]],
        ["files.iso", ["--format", "iso9660"]],
      ] as const)
        await shell(
          ["bsdtar", "-cf", at(name), ...flags, "Design", "Photos.bin"],
          source,
        );
      await writeFile(at("Budget.csv"), "a,b\n".repeat(1000));
      await shell(["gzip", "-k", "-N", "Budget.csv"], root);
      await shell(["zstd", "-q", "-k", "Budget.csv"], root);
      await shell(["xz", "-k", "Budget.csv"], root);
      await shell(["bzip2", "-k", "Budget.csv"], root);
      await writeFile(at("console.iso"), new Uint8Array(64 * 1024));
      await writeFile(
        at("spec.zip"),
        "#mtree\n./x type=file contents=/etc/hostname\n",
      );
    });

    afterAll(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it("lists the entries of every container format with sizes and times", async () => {
      for (const [name, format] of [
        ["files.zip", "zip"],
        ["files.tar.gz", "tar"],
        ["files.tar.zst", "tar"],
        ["files.tar.xz", "tar"],
        ["files.7z", "7z"],
        ["files.iso", "iso"],
      ] as const) {
        const result = await listing(name, format);
        expect(names(result)).toEqual([
          "Design",
          "Design/notes [draft].txt",
          "Photos.bin",
        ]);
        if (result.type !== "entries")
          throw new Error(`${name} was not listed`);
        expect(result.truncated).toBeNull();
        const photos = result.entries.find(
          (entry) => entry.name === "Photos.bin",
        );
        expect(photos?.size).toBe(5000);
        expect(photos?.type).toBe("file");
        expect(photos?.mtime).toBe(Date.parse("2026-03-04T05:06:07Z"));
      }
    });

    it("reads a single compressed file's name and size from its header", async () => {
      expect(await listing("Budget.csv.gz", "gzip")).toEqual({
        type: "compressed",
        name: "Budget.csv",
        size: 4000,
      });
      expect(await listing("Budget.csv.zst", "zstd")).toEqual({
        type: "compressed",
        name: "Budget.csv",
        size: 4000,
      });
      expect(await listing("Budget.csv.xz", "xz")).toEqual({
        type: "compressed",
        name: "Budget.csv",
        size: 4000,
      });
      expect(await listing("Budget.csv.bz2", "bzip2")).toEqual({
        type: "compressed",
        name: "Budget.csv",
        size: null,
      });
    });

    it("gives no size for gzip members whose last one cannot be the whole file", async () => {
      const noise = crypto.getRandomValues(new Uint8Array(20_000));
      const nothing = gzipSync(new Uint8Array());
      for (const [name, bytes, size] of [
        ["blocks.vcf.gz", Buffer.concat([gzipSync(noise), nothing]), null],
        ["noise.bin.gz", gzipSync(noise), noise.length],
        ["empty.txt.gz", nothing, 0],
      ] as const) {
        await writeFile(at(name), bytes);
        expect(await listing(name, "gzip")).toMatchObject({ size });
      }
    });

    it("marks a listing cut short by a damaged archive as incomplete", async () => {
      const source = at("many");
      await mkdir(source);
      for (let index = 0; index < 40; index++)
        await writeFile(
          path.join(source, `Photo ${index}.bin`),
          new Uint8Array(2000),
        );
      await shell(["bsdtar", "-cf", at("whole.tar"), "."], source);
      const whole = await Bun.file(at("whole.tar")).bytes();
      await writeFile(at("cut.tar"), whole.subarray(0, whole.length / 2));
      const result = await listing("cut.tar", "tar");
      if (result.type !== "entries") throw new Error("cut.tar was not listed");
      expect(result.entries.length).toBeGreaterThan(0);
      expect(result.entries.length).toBeLessThan(40);
      expect(result.truncated).toBe("damaged");
    });

    it("reads no xz index its footer places outside the file", async () => {
      const xz = await Bun.file(at("Budget.csv.xz")).bytes();
      const forged = new Uint8Array(xz);
      // The footer's backward size, claiming a 16 MiB index in a file of a few hundred bytes.
      new DataView(forged.buffer).setUint32(forged.length - 8, 0x3fffff, true);
      await writeFile(at("forged.csv.xz"), forged);
      expect(await listing("forged.csv.xz", "xz")).toEqual({
        type: "compressed",
        name: "forged.csv",
        size: null,
      });
    });

    it("never hands bsdtar a file whose bytes are not an archive", async () => {
      expect(await listing("console.iso", "iso")).toEqual({
        type: "unreadable",
      });
      expect(await listing("spec.zip", "zip")).toEqual({ type: "unreadable" });
    });

    it("reads out one entry by its exact name, globs and all", async () => {
      for (const name of ["files.zip", "files.tar.gz", "files.7z"]) {
        const { bytes, complete } = await opened(name, (file) =>
          ArchiveContents.entry(file, "Design/notes [draft].txt", signal()),
        );
        expect(new TextDecoder().decode(bytes)).toBe("Budget notes\n");
        expect(complete).toBe(true);
      }
      await expect(
        opened("files.zip", (file) =>
          ArchiveContents.entry(file, "Design/*", signal()),
        ),
      ).rejects.toThrow();
      await expect(
        opened("console.iso", (file) =>
          ArchiveContents.entry(file, "a", signal()),
        ),
      ).rejects.toBeInstanceOf(ArchiveEntryRefused);
    });

    it("reads out files stored with absolute paths by the names it lists", async () => {
      await shell(
        ["bsdtar", "-cPf", at("absolute.tar"), at("source/Photos.bin")],
        root,
      );
      const [name = ""] = names(await listing("absolute.tar", "tar"));
      expect(name).toEndWith("source/Photos.bin");
      const read = (entry: string) =>
        opened("absolute.tar", (file) =>
          ArchiveContents.entry(file, entry, signal()),
        );
      expect(await read(name)).toEqual({
        bytes: Buffer.alloc(5000, 7),
        complete: true,
      });
      await expect(read("source/Photos.bin")).rejects.toBeInstanceOf(
        ArchiveReadFailed,
      );
    });

    it("refuses a hard link, which holds no bytes, and still reads empty files", async () => {
      const source = at("linked");
      await mkdir(source);
      await writeFile(path.join(source, "a b.txt"), "Budget\n");
      await link(path.join(source, "a b.txt"), path.join(source, "hard.txt"));
      await writeFile(path.join(source, "empty.txt"), "");
      await shell(
        ["bsdtar", "-cf", at("linked.tar"), "a b.txt", "hard.txt", "empty.txt"],
        source,
      );
      const read = (entry: string) =>
        opened("linked.tar", (file) =>
          ArchiveContents.entry(file, entry, signal()),
        );
      expect((await read("a b.txt")).bytes.toString()).toBe("Budget\n");
      expect(await read("empty.txt")).toEqual({
        bytes: Buffer.alloc(0),
        complete: true,
      });
      await expect(read("hard.txt")).rejects.toBeInstanceOf(
        ArchiveEntryRefused,
      );
    });

    it("reads out an entry whose name looks like an argument placeholder", async () => {
      const source = at("placeholder");
      await mkdir(source);
      await writeFile(path.join(source, "{source}.txt"), "Budget\n");
      await shell(
        [
          "bsdtar",
          "-cf",
          at("placeholder.zip"),
          "--format",
          "zip",
          "{source}.txt",
        ],
        source,
      );
      const { bytes } = await opened("placeholder.zip", (file) =>
        ArchiveContents.entry(file, "{source}.txt", signal()),
      );
      expect(bytes.toString()).toBe("Budget\n");
    });

    it("reads only an entry's first bytes when asked for no more", async () => {
      expect(
        await opened("files.zip", (file) =>
          ArchiveContents.entry(file, "Photos.bin", signal(), 100),
        ),
      ).toEqual({ bytes: Buffer.alloc(100, 7), complete: false });
    });

    it("decompresses a file compressed on its own, whole or its first bytes", async () => {
      for (const name of [
        "Budget.csv.gz",
        "Budget.csv.zst",
        "Budget.csv.xz",
        "Budget.csv.bz2",
      ]) {
        const whole = await opened(name, (file) =>
          ArchiveContents.decompress(file, signal()),
        );
        expect(whole.bytes.toString()).toBe("a,b\n".repeat(1000));
        expect(whole.complete).toBe(true);
        const start = await opened(name, (file) =>
          ArchiveContents.decompress(file, signal(), 8),
        );
        expect(start).toEqual({
          bytes: Buffer.from("a,b\na,b\n"),
          complete: false,
        });
      }
    });

    it("decompresses nothing that is not compressed on its own", async () => {
      for (const name of ["files.zip", "files.7z", "console.iso"])
        await expect(
          opened(name, (file) => ArchiveContents.decompress(file, signal())),
        ).rejects.toBeInstanceOf(ArchiveEntryRefused);
    });
  },
);
