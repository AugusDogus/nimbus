import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ContentIndex, type ContentIndexWriter } from "./content-index";
import {
  provideContentSearch,
  type ContentSearchService,
} from "./content-search";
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
    ).toEqual({ entries: [], total: 0, more: false, complete: true });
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
