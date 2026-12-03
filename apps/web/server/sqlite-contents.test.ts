import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseContents } from "@/lib/database-contents";
import { SqliteContents } from "./sqlite-contents";

const signal = () => new AbortController().signal;

let root = "";
const at = (name: string) => path.join(root, name);

async function opened<T>(
  name: string,
  read: (file: Parameters<typeof SqliteContents.tables>[0]) => Promise<T>,
) {
  const handle = await open(at(name), "r");
  try {
    return await read({ handle, stats: await handle.stat() });
  } finally {
    await handle.close();
  }
}

const tables = (name: string) =>
  opened(name, (file) => SqliteContents.tables(file, signal()));
const rows = (name: string, table: string) =>
  opened(name, (file) => SqliteContents.rows(file, table, signal()));

describe.skipIf(!SqliteContents.available())("SqliteContents", () => {
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "nimbus-sqlite-"));
    const db = new Database(at("Budget.db"));
    db.run(
      "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT, photo BLOB, note TEXT, score REAL)",
    );
    db.run(
      "INSERT INTO people (name, photo, note, score) VALUES (?, ?, ?, ?)",
      [
        "Sam",
        new Uint8Array(12),
        "x".repeat(DatabaseContents.limits.text + 50),
        1.5,
      ],
    );
    db.run("INSERT INTO people (name) VALUES ('Alex')");
    db.run('CREATE TABLE "odd ""name""" (value INTEGER)');
    const insert = db.prepare('INSERT INTO "odd ""name""" VALUES (?)');
    for (let index = 0; index < DatabaseContents.limits.rows + 5; index++)
      insert.run(index);
    db.run(
      `CREATE TABLE wide (${Array.from({ length: DatabaseContents.limits.columns + 2 }, (_, index) => `c${index}`).join(", ")})`,
    );
    db.run("CREATE TABLE events (at INTEGER)");
    db.transaction(() => {
      const event = db.prepare("INSERT INTO events VALUES (?)");
      for (let index = 0; index <= DatabaseContents.limits.count; index++)
        event.run(index);
    })();
    db.run("CREATE VIEW names AS SELECT name FROM people");
    db.run("CREATE VIRTUAL TABLE search USING fts5(body)");
    db.close();

    const wal = new Database(at("Photos.sqlite"));
    wal.run("PRAGMA journal_mode = WAL");
    wal.run("CREATE TABLE photos (title TEXT)");
    wal.run("INSERT INTO photos VALUES ('Design')");
    wal.run("PRAGMA wal_checkpoint(TRUNCATE)");
    wal.close();

    await writeFile(at("notes.db"), "Not a database at all\n");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists a database's own tables with their row counts", async () => {
    const listed = await tables("Budget.db");
    if (listed.type !== "tables") throw new Error("Budget.db was not listed");
    // A virtual table's own storage is plain tables, listed as such; the view is not.
    expect(listed.tables.map((table) => table.name)).toEqual([
      "events",
      'odd "name"',
      "people",
      "search_config",
      "search_content",
      "search_data",
      "search_docsize",
      "search_idx",
      "wide",
    ]);
    expect(listed.tables).toContainEqual({
      name: 'odd "name"',
      rows: DatabaseContents.limits.rows + 5,
      moreRows: false,
    });
    expect(listed.tables).toContainEqual({
      name: "people",
      rows: 2,
      moreRows: false,
    });
    // Counting stops past its limit.
    expect(listed.tables).toContainEqual({
      name: "events",
      rows: DatabaseContents.limits.count,
      moreRows: true,
    });
    expect(listed.moreTables).toBe(false);
    expect(await tables("Photos.sqlite")).toEqual({
      type: "tables",
      tables: [{ name: "photos", rows: 1, moreRows: false }],
      moreTables: false,
    });
  });

  it("reads a table's first rows as text, blobs by size", async () => {
    expect(await rows("Budget.db", "people")).toEqual({
      type: "rows",
      columns: ["id", "name", "photo", "note", "score"],
      rows: [
        [
          "1",
          "Sam",
          { blob: 12 },
          `${"x".repeat(DatabaseContents.limits.text)}…`,
          "1.5",
        ],
        ["2", "Alex", null, null, null],
      ],
      moreRows: false,
      moreColumns: false,
    });
    const odd = await rows("Budget.db", 'odd "name"');
    expect(odd).toMatchObject({ type: "rows", moreRows: true });
    expect(odd.type === "rows" && odd.rows.length).toBe(
      DatabaseContents.limits.rows,
    );
    const wide = await rows("Budget.db", "wide");
    expect(wide).toMatchObject({ type: "rows", moreColumns: true });
    expect(wide.type === "rows" && wide.columns.length).toBe(
      DatabaseContents.limits.columns,
    );
  });

  it("reads no view, virtual table or table it does not list", async () => {
    for (const table of ["names", "search", "sqlite_schema", "missing"])
      expect(await rows("Budget.db", table)).toEqual({ type: "unreadable" });
  });

  it("opens nothing whose first bytes are not a SQLite header", async () => {
    expect(await tables("notes.db")).toEqual({ type: "unreadable" });
  });

  it("leaves no journal or WAL file beside the database", async () => {
    await tables("Photos.sqlite");
    for (const suffix of ["-wal", "-shm", "-journal"])
      expect(await Bun.file(at(`Photos.sqlite${suffix}`)).exists()).toBe(false);
  });
});
