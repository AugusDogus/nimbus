import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ContentIndex, type ContentIndexWriter } from "./content-index";
import {
  ContentSearch,
  provideContentSearch,
  type ContentSearchService,
} from "./content-search";
import { ContentQuery } from "./content-query";
import { ContentVectors, type ContentVectorsWriter } from "./content-vectors";
import { SemanticAssets } from "./semantic-assets";
import { appRouter } from "./routers";
import { createTestDriveStore, indexedContentSearch } from "./testing";

describe("catalog.searchText", () => {
  let directory: string;
  let root: string;
  let database: string;
  let writer: ContentIndexWriter;
  let previousRoot: string | undefined;
  let memory: ReturnType<typeof createTestDriveStore>;
  const caller = (id: string) =>
    appRouter.createCaller({
      headers: new Headers(),
      session: { user: { id } },
      sessionStillValid: async () => true,
      drive: memory.store,
      preferences: {
        getUserPreferences: async () => null,
        setUserPreferences: async (_id, value) => value,
      },
    });

  /** A file on disk, indexed with its text. */
  async function indexed(relative: string, text: string) {
    const at = path.join(root, relative);
    await mkdir(path.dirname(at), { recursive: true });
    await writeFile(at, text);
    const stats = await stat(at);
    writer.write([
      {
        path: relative,
        dev: stats.dev,
        ino: stats.ino,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        extractor: 1,
        state: "text",
        text,
      },
    ]);
  }

  beforeEach(async () => {
    previousRoot = process.env.NIMBUS_DATA_ROOT;
    directory = await mkdtemp(path.join(os.tmpdir(), "nimbus-content-search-"));
    root = path.join(directory, "data");
    await mkdir(root);
    process.env.NIMBUS_DATA_ROOT = root;
    database = path.join(directory, "content-index.db");
    writer = ContentIndex.openWriter(database);
    provideContentSearch(indexedContentSearch(database));
    memory = createTestDriveStore();
    memory.grants.set("shared", {
      id: "shared",
      subject: { type: "user", id: "reader" },
      path: "Shared",
      permission: "read",
    });
    await indexed("Shared/Trip.txt", "Train to Lisbon, deposit paid.");
    await indexed("Shared/Notes/Budget.md", "Deposit for flowers.");
    await indexed("Private/Plan.txt", "Deposit due Friday.");
  });

  afterEach(async () => {
    writer.close();
    await rm(directory, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
    else process.env.NIMBUS_DATA_ROOT = previousRoot;
  });

  it("finds, counts and snippets only files the caller can read", async () => {
    const found = await caller("reader").catalog.searchText({
      query: "deposit ",
    });
    expect(found.total).toBe(2);
    expect(found.more).toBe(false);
    expect(found.entries.map((entry) => entry.path).sort()).toEqual([
      "Shared/Notes/Budget.md",
      "Shared/Trip.txt",
    ]);
    const trip = found.entries.find((entry) => entry.name === "Trip.txt");
    expect(trip).toMatchObject({
      type: "file",
      permission: "read",
      fixed: false,
      snippet: {
        text: "Train to Lisbon, deposit paid.",
        ranges: [[17, 24]],
      },
    });
  });

  it("finds everything for an administrator, under the folder asked for", async () => {
    const admin = caller("user-1");
    expect((await admin.catalog.searchText({ query: "deposit " })).total).toBe(
      3,
    );
    const inShared = await admin.catalog.searchText({
      query: "deposit ",
      path: "Shared/Notes",
    });
    expect(inShared.entries.map((entry) => entry.path)).toEqual([
      "Shared/Notes/Budget.md",
    ]);
  });

  it("answers nothing under a folder the caller cannot browse", async () => {
    expect(
      await caller("reader").catalog.searchText({
        query: "deposit ",
        path: "Private",
      }),
    ).toEqual({
      entries: [],
      total: 0,
      more: false,
      complete: true,
      ranking: "words",
    });
  });

  it("pages by offset", async () => {
    const admin = caller("user-1");
    const first = await admin.catalog.searchText({
      query: "deposit ",
      limit: 2,
    });
    const second = await admin.catalog.searchText({
      query: "deposit ",
      limit: 2,
      offset: 2,
    });
    expect(first.more).toBe(true);
    expect(second.more).toBe(false);
    expect(
      new Set([...first.entries, ...second.entries].map((entry) => entry.path))
        .size,
    ).toBe(3);
  });

  it("keeps the first page's ranking on later pages when the meaning comes late", async () => {
    await indexed("Shared/Lease.txt", "Rent is due monthly.");
    const lease = writer.get("Shared/Lease.txt");
    const query = ContentQuery.parse("deposit ");
    const reader = ContentIndex.openReader(database);
    if (!lease || !query || !reader) throw new Error("No file, query or index");
    // Found by meaning alone, and first in its list.
    const meaning = {
      vector: new Float32Array([1]),
      vectors: {
        nearest: () => [
          { doc: lease.id, path: lease.path, start: 0, end: 4, similarity: 1 },
        ],
        close: () => {},
      },
    };
    const request = {
      query,
      text: "deposit ",
      filter: { root: "", scope: { type: "all" as const } },
      limit: 1,
    };
    try {
      const first = ContentSearch.answer(reader, { ...request, offset: 0 });
      expect(first.ranking).toBe("words");
      const later = [1, 2].map((offset) =>
        ContentSearch.answer(
          reader,
          { ...request, offset, ranking: first.ranking },
          meaning,
        ),
      );
      const found = [first, ...later].flatMap((page) => page.hits);
      expect(new Set(found.map((hit) => hit.path)).size).toBe(first.total);
      expect(later.map((page) => page.total)).toEqual([3, 3]);
      expect(
        ContentSearch.answer(reader, { ...request, offset: 0 }, meaning),
      ).toMatchObject({ ranking: "fused", total: 4 });
    } finally {
      reader.close();
    }
  });

  it("checks each hit again, and cuts snippets only for those that pass", async () => {
    // An index that ignores the caller's scope, as a stale one could, and a file gone from disk.
    const honest = indexedContentSearch(database);
    const asked: string[] = [];
    const leaky: ContentSearchService = {
      search: (request, options) =>
        honest.search(
          { ...request, filter: { ...request.filter, scope: { type: "all" } } },
          options,
        ),
      snippets: (query, hits) => {
        asked.push(...hits.map((hit) => hit.path));
        return honest.snippets(query, hits);
      },
    };
    provideContentSearch(leaky);
    await rm(path.join(root, "Shared/Notes/Budget.md"));
    const found = await caller("reader").catalog.searchText({
      query: "deposit ",
    });
    expect(found.entries.map((entry) => entry.path)).toEqual([
      "Shared/Trip.txt",
    ]);
    expect(asked).toEqual(["Shared/Trip.txt"]);
  });

  it("finds nothing in punctuation alone", async () => {
    expect(
      await caller("user-1").catalog.searchText({ query: "--" }),
    ).toMatchObject({ entries: [], total: 0 });
  });
});

const extension = SemanticAssets.sqliteVec();

describe.skipIf(extension === null)(
  "catalog.searchText by meaning (run scripts/semantic-assets.sh)",
  () => {
    const model = { id: "test", dimensions: 3 };
    let directory: string;
    let root: string;
    let paths: { file: string; contentIndex: string; extension: string };
    let writer: ContentIndexWriter;
    let vectors: ContentVectorsWriter;
    let previousRoot: string | undefined;
    let memory: ReturnType<typeof createTestDriveStore>;
    const caller = (id: string) =>
      appRouter.createCaller({
        headers: new Headers(),
        session: { user: { id } },
        sessionStillValid: async () => true,
        drive: memory.store,
        preferences: {
          getUserPreferences: async () => null,
          setUserPreferences: async (_id, value) => value,
        },
      });
    const unit = (...values: number[]) => {
      const length = Math.hypot(...values);
      return new Float32Array(values.map((value) => value / length));
    };
    /** What each search means, as a direction: housing costs point east. */
    const meanings: Record<string, Float32Array> = {
      "housing costs": unit(1, 0, 0),
      "rent housing": unit(1, 0.2, 0),
    };
    const opening =
      "Monthly payment for the flat is due on the first day of each month.";

    /** A file on disk, indexed with its text and one passage pointing `direction`. */
    async function indexed(
      relative: string,
      text: string,
      direction: Float32Array,
    ) {
      const at = path.join(root, relative);
      await mkdir(path.dirname(at), { recursive: true });
      await writeFile(at, text);
      const stats = await stat(at);
      writer.write([
        {
          path: relative,
          dev: stats.dev,
          ino: stats.ino,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          extractor: 1,
          state: "text",
          text,
        },
      ]);
      vectors.write(
        vectors.pending(10).map((doc) => ({
          doc,
          type: "chunks" as const,
          chunks: [{ start: 0, end: text.length, vector: direction }],
        })),
      );
    }

    beforeEach(async () => {
      previousRoot = process.env.NIMBUS_DATA_ROOT;
      directory = await mkdtemp(path.join(os.tmpdir(), "nimbus-meaning-"));
      root = path.join(directory, "data");
      await mkdir(root);
      process.env.NIMBUS_DATA_ROOT = root;
      paths = {
        file: path.join(directory, "content-vectors.db"),
        contentIndex: path.join(directory, "content-index.db"),
        extension: extension ?? "",
      };
      writer = ContentIndex.openWriter(paths.contentIndex);
      vectors = ContentVectors.openWriter(paths, model);
      provideContentSearch(
        indexedContentSearch(paths.contentIndex, {
          open: () => ContentVectors.openReader(paths, model),
          embed: (text) => meanings[text.trim()] ?? null,
        }),
      );
      memory = createTestDriveStore();
      memory.grants.set("shared", {
        id: "shared",
        subject: { type: "user", id: "reader" },
        path: "Shared",
        permission: "read",
      });
      await indexed("Shared/Lease.txt", opening, unit(1, 0.1, 0));
      await indexed("Private/Lease.txt", opening, unit(1, 0, 0.1));
      await indexed("Shared/Rent.txt", "Rent receipts for Sam.", unit(0, 1, 0));
      await indexed("Shared/Recipe.txt", "Pancakes with eggs.", unit(0, 0, 1));
    });

    afterEach(async () => {
      vectors.close();
      writer.close();
      await rm(directory, { recursive: true, force: true });
      if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
      else process.env.NIMBUS_DATA_ROOT = previousRoot;
    });

    it("finds a file by meaning alone, only for callers who can read it, showing its passage's opening words", async () => {
      const found = await caller("reader").catalog.searchText({
        query: "housing costs",
      });
      expect(found.entries.map((entry) => entry.path)).toEqual([
        "Shared/Lease.txt",
      ]);
      expect(found.total).toBe(1);
      expect(found.entries[0]?.snippet).toEqual({ text: opening, ranges: [] });
      const admin = await caller("user-1").catalog.searchText({
        query: "housing costs",
      });
      expect(admin.entries.map((entry) => entry.path).sort()).toEqual([
        "Private/Lease.txt",
        "Shared/Lease.txt",
      ]);
    });

    it("fuses files with any of the words and files found by meaning, marking the words", async () => {
      const found = await caller("reader").catalog.searchText({
        query: "rent housing",
      });
      // Rent.txt has one of the words; Lease.txt means them. Each is first in its list.
      expect(found.entries.map((entry) => entry.path)).toEqual([
        "Shared/Lease.txt",
        "Shared/Rent.txt",
      ]);
      expect(found.total).toBe(2);
      expect(found.entries[1]?.snippet).toEqual({
        text: "Rent receipts for Sam.",
        ranges: [[0, 4]],
      });
    });

    it("matches every word, as before, for a search whose meaning is not known", async () => {
      const found = await caller("reader").catalog.searchText({
        query: "rent receipts",
      });
      expect(found.entries.map((entry) => entry.path)).toEqual([
        "Shared/Rent.txt",
      ]);
      expect(
        (await caller("reader").catalog.searchText({ query: "rent flat" }))
          .total,
      ).toBe(0);
    });
  },
);
