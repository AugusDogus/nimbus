import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  ftruncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ContentIndex,
  CRAWLED_KEY,
  type ContentIndexWriter,
} from "@nimbus/api/content-index";
import { ContentQuery } from "@nimbus/api/content-query";
import { ContentExtractors } from "./content-extractors";
import type { ExtractReply } from "./content-extract-protocol";
import {
  createContentIndexer,
  type ContentIndexer,
  type CrawlReport,
} from "./content-indexer";

let directory = "";
let root = "";
let database = "";
let writer: ContentIndexWriter;
let indexer: ContentIndexer | null = null;
/** Files the fake extraction process was asked to read, by drive path. */
let extracted: string[] = [];

/** Reads a "document" as its bytes' text, as the real process would its words. */
const extractors = {
  extract: async (request: { path: string }): Promise<ExtractReply> => {
    extracted.push(request.path);
    return {
      type: "text",
      text: readFileSync(request.path, "utf8"),
      partial: false,
    };
  },
  pdf: async (file: string): Promise<ExtractReply> => {
    extracted.push(file);
    return { type: "damaged" };
  },
};

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "nimbus-indexer-"));
  root = path.join(directory, "data");
  mkdirSync(root);
  database = path.join(directory, "content-index.db");
  writer = ContentIndex.openWriter(database);
  extracted = [];
});

afterEach(async () => {
  await indexer?.stop();
  indexer = null;
  writer.close();
  rmSync(directory, { recursive: true, force: true });
});

const put = (relative: string, text: string | Uint8Array) => {
  const at = path.join(root, relative);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, text);
};

function start() {
  const crawled = Promise.withResolvers<CrawlReport>();
  indexer = createContentIndexer({
    root,
    writer,
    extractors,
    settleMs: 20,
    flushMs: 10,
    report: crawled.resolve,
    failed: crawled.reject,
  });
  indexer.start();
  return crawled.promise;
}

function find(typed: string) {
  const reader = ContentIndex.openReader(database);
  const query = ContentQuery.parse(typed);
  if (!reader || !query) throw new Error("No index or query");
  try {
    return reader
      .search(query, { root: "", scope: { type: "all" } }, 50, 0)
      .hits.map((hit) => hit.path)
      .sort();
  } finally {
    reader.close();
  }
}

async function until(check: () => boolean) {
  for (let tries = 0; tries < 200; tries++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("The index did not catch up in time.");
}

describe("content indexer", () => {
  it("crawls the drive, reading files with words and nothing else", async () => {
    put("Notes/plan.md", "Deposit due Friday");
    put("Notes/Report.docx", "Quarterly deposit summary");
    put("README", "plain words without an extension");
    put("Photos/beach.jpg", new Uint8Array([0xff, 0xd8, 0xff]));
    put(".nimbus/hidden.txt", "deposit");
    const report = await start();
    expect(report).toMatchObject({ files: 3, read: 3, crawled: true });
    expect(find("deposit ")).toEqual(["Notes/Report.docx", "Notes/plan.md"]);
    expect(find("extension ")).toEqual(["README"]);
    expect(extracted).toHaveLength(1);
    expect(writer.meta(CRAWLED_KEY)).toBe("1");
  });

  it("retries unchanged files after an extractor could not start", async () => {
    put("report.docx", "Quarterly deposit");
    const failures: unknown[] = [];
    const crawled = Promise.withResolvers<CrawlReport>();
    // Bun refuses a null byte before the child can start or inspect the file.
    const unavailable = ContentExtractors.create({ script: "invalid\0path" });
    indexer = createContentIndexer({
      root,
      writer,
      extractors: unavailable,
      failed: (error) => failures.push(error),
      report: crawled.resolve,
    });
    try {
      indexer.start();
      expect((await crawled.promise).read).toBe(0);
      expect(failures).toMatchObject([{ _tag: "ProcessStartFailure" }]);
      expect(writer.paths()).toEqual([]);
    } finally {
      await indexer.stop();
      unavailable.close();
    }
    expect((await start()).read).toBe(1);
    expect(find("deposit ")).toEqual(["report.docx"]);
  });

  it("wakes a paused crawl on shutdown without reading another file", async () => {
    put("report.docx", "Quarterly deposit");
    indexer = createContentIndexer({ root, writer, extractors });
    indexer.pause(60_000);
    indexer.start();
    await indexer.stop();
    expect(extracted).toEqual([]);
  });

  it("resumes after a restart without reading unchanged files again", async () => {
    put("a.docx", "first");
    put("b.docx", "second");
    await start();
    expect(extracted).toHaveLength(2);
    await indexer?.stop();
    extracted = [];
    put("b.docx", "second, edited later");
    put("c.docx", "third");
    const report = await start();
    expect(report).toMatchObject({ files: 3, read: 2 });
    expect(extracted).toHaveLength(2);
    expect(find("edited ")).toEqual(["b.docx"]);
  });

  it("reads a changed file again once it settles, and forgets deleted ones", async () => {
    put("Trip/plan.txt", "train at nine");
    put("Trip/Day 2/notes.txt", "train back");
    put("Other.txt", "train");
    await start();
    put("Trip/plan.txt", "bus at ten");
    indexer?.changed(path.join(root, "Trip/plan.txt"));
    await until(() => find("bus ").length === 1);
    expect(find("train ")).toEqual(["Other.txt", "Trip/Day 2/notes.txt"]);
    rmSync(path.join(root, "Trip"), { recursive: true });
    indexer?.changed(path.join(root, "Trip"));
    await until(() => find("train ").length === 1);
    expect(writer.paths()).toEqual(["Other.txt"]);
  });

  it("follows a rename made outside Nimbus without reading the file again", async () => {
    put("Drafts/letter.docx", "Dear Sam");
    await start();
    extracted = [];
    renameSync(path.join(root, "Drafts"), path.join(root, "Sent"));
    indexer?.changed(path.join(root, "Drafts"));
    indexer?.changed(path.join(root, "Sent"));
    await until(() => writer.paths().includes("Sent/letter.docx"));
    expect(writer.paths()).toEqual(["Sent/letter.docx"]);
    expect(extracted).toEqual([]);
    expect(find("sam ")).toEqual(["Sent/letter.docx"]);
  });

  it.each(["watcher", "Nimbus"])(
    "reads a file again when a rename by %s changes how it is read",
    async (by) => {
      put("x.txt", "%PDF-1.7 abc");
      await start();
      expect(writer.get("x.txt")).toMatchObject({ state: "text" });
      renameSync(path.join(root, "x.txt"), path.join(root, "x.pdf"));
      if (by === "Nimbus") indexer?.relocated("x.txt", "x.pdf");
      else {
        indexer?.changed(path.join(root, "x.txt"));
        indexer?.changed(path.join(root, "x.pdf"));
      }
      await until(() => writer.get("x.pdf")?.state === "damaged");
      expect(extracted).toHaveLength(1);
      expect(writer.paths()).toEqual(["x.pdf"]);
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "keeps an unreadable folder's files while applying other changes",
    async () => {
      put("b.txt", "gone soon");
      put("priv/a.txt", "kept words");
      const failures: unknown[] = [];
      const crawled = Promise.withResolvers<CrawlReport>();
      indexer = createContentIndexer({
        root,
        writer,
        extractors,
        settleMs: 20,
        flushMs: 10,
        report: crawled.resolve,
        failed: (error) => failures.push(error),
      });
      indexer.start();
      await crawled.promise;
      chmodSync(path.join(root, "priv"), 0);
      try {
        rmSync(path.join(root, "b.txt"));
        put("new.txt", "fresh words");
        for (const name of ["priv/a.txt", "b.txt", "new.txt"])
          indexer.changed(path.join(root, name));
        await until(() => writer.paths().includes("new.txt"));
        await until(() => !writer.paths().includes("b.txt"));
        expect(writer.paths()).toEqual(["new.txt", "priv/a.txt"]);
        expect(failures).toMatchObject([{ code: "EACCES" }]);
      } finally {
        chmodSync(path.join(root, "priv"), 0o700);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "keeps the words of an unreadable folder's files at a disk check",
    async () => {
      put("b.txt", "gone soon");
      put("priv/a.txt", "kept words");
      await start();
      await indexer?.stop();
      chmodSync(path.join(root, "priv"), 0);
      try {
        rmSync(path.join(root, "b.txt"));
        expect(await start()).toMatchObject({ removed: 1 });
        expect(writer.paths()).toEqual(["priv/a.txt"]);
      } finally {
        chmodSync(path.join(root, "priv"), 0o700);
      }
    },
  );

  it("follows changes to top-level names that begin with two dots", async () => {
    put("..draft.txt", "old");
    await start();
    put("..draft.txt", "rewritten");
    indexer?.changed(path.join(root, "..draft.txt"));
    await until(() => find("rewritten ").length === 1);
    expect(find("rewritten ")).toEqual(["..draft.txt"]);
  });

  it("moves rows for a move Nimbus made, reading nothing", async () => {
    put("Old/a.txt", "kept words");
    await start();
    renameSync(path.join(root, "Old"), path.join(root, "New"));
    indexer?.relocated("Old", "New");
    expect(find("kept ")).toEqual(["New/a.txt"]);
  });

  it("stores a file past its size cap as too large without reading it", async () => {
    const at = path.join(root, "Huge.xlsx");
    const fd = openSync(at, "w");
    ftruncateSync(fd, 21 * 1024 * 1024);
    closeSync(fd);
    await start();
    expect(writer.get("Huge.xlsx")).toMatchObject({ state: "too-large" });
    expect(extracted).toEqual([]);
  });

  it("keeps a reader's failure, so the file is not read again until it changes", async () => {
    put("broken.pdf", "%PDF nonsense");
    await start();
    expect(writer.get("broken.pdf")).toMatchObject({ state: "damaged" });
    await indexer?.stop();
    extracted = [];
    await start();
    expect(extracted).toEqual([]);
  });

  it("ignores events outside the drive and in Nimbus's own folder", async () => {
    await start();
    put(".nimbus/state.txt", "secret");
    indexer?.changed(path.join(root, ".nimbus/state.txt"));
    indexer?.changed(path.join(directory, "elsewhere.txt"));
    await Bun.sleep(60);
    expect(writer.paths()).toEqual([]);
  });
});
