import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database as SQLite } from "bun:sqlite";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTableName, is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { openDatabase } from "./connection";
import * as schema from "./schema";
import {
  migrateDatabase,
  safetyTable,
  upgradeDatabase,
} from "./migrate-database";

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);
let client: SQLite;

beforeEach(() => {
  ({ sqlite: client } = openDatabase(":memory:"));
});
afterEach(() => {
  client.close();
});

/** Run the statements of one committed migration file. */
async function runMigration(name: string) {
  const text = await readFile(
    new URL(`../../drizzle/${name}`, import.meta.url),
    "utf8",
  );
  for (const statement of text.split("--> statement-breakpoint"))
    if (statement.trim()) client.run(statement);
}

test("fresh database migrations can be rerun and preserve the last active administrator", () => {
  migrateDatabase(client);
  migrateDatabase(client);
  client.run(
    "INSERT INTO user (id, name, email, role) VALUES ('first', 'First', 'first@example.test', 'admin')",
  );
  expect(() =>
    client.run("UPDATE user SET role = 'user' WHERE id = 'first'"),
  ).toThrow("Nimbus requires an active administrator");
  expect(() =>
    client.run("UPDATE user SET banned = 1 WHERE id = 'first'"),
  ).toThrow("Nimbus requires an active administrator");
  expect(() => client.run("DELETE FROM user WHERE id = 'first'")).toThrow(
    "Nimbus requires an active administrator",
  );
  client.run(
    "INSERT INTO user (id, name, email, role) VALUES ('second', 'Second', 'second@example.test', 'user,admin')",
  );
  client.run("UPDATE user SET role = 'user' WHERE id = 'first'");
  expect(
    client.query("SELECT id, role FROM user ORDER BY id").values(),
  ).toEqual([
    ["first", "user"],
    ["second", "user,admin"],
  ]);
  expect(() => client.run("DELETE FROM user WHERE id = 'second'")).toThrow(
    "Nimbus requires an active administrator",
  );
});

/** A migrations folder holding `migrations`, in order. */
async function migrationsFixture(migrations: string[]) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "nimbus-migrations-"));
  await mkdir(path.join(folder, "meta"));
  const entries = migrations.map((_, idx) => ({
    idx,
    version: "6",
    when: 1000 + idx,
    tag: `000${idx}_fixture`,
    breakpoints: true,
  }));
  await writeFile(
    path.join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries }),
  );
  await Promise.all(
    migrations.map((text, idx) =>
      writeFile(path.join(folder, `000${idx}_fixture.sql`), text),
    ),
  );
  return folder;
}

test("a migration that leaves orphaned rows is rolled back before it is recorded", async () => {
  const parent =
    "CREATE TABLE parent (id text PRIMARY KEY);--> statement-breakpoint\nCREATE TABLE child (parent_id text REFERENCES parent(id));";
  const orphan = "INSERT INTO child (parent_id) VALUES ('missing');";
  const first = await migrationsFixture([parent]);
  const both = await migrationsFixture([parent, orphan]);
  try {
    migrateDatabase(client, { migrationsFolder: first });
    expect(() => migrateDatabase(client, { migrationsFolder: both })).toThrow(
      "rolled back",
    );
    expect(
      client.query("SELECT count(*) AS n FROM __drizzle_migrations").get(),
    ).toEqual({ n: 1 });
    expect(client.query("SELECT count(*) AS n FROM child").get()).toEqual({
      n: 0,
    });
    expect(() =>
      client.run("INSERT INTO child (parent_id) VALUES ('missing')"),
    ).toThrow("FOREIGN KEY constraint failed");
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(both, { recursive: true, force: true });
  }
});

test("an existing database is snapshotted only when migrations are pending", async () => {
  const parent = "CREATE TABLE parent (id text PRIMARY KEY);";
  const child = "CREATE TABLE child (id text PRIMARY KEY);";
  const first = await migrationsFixture([parent]);
  const both = await migrationsFixture([parent, child]);
  const snapshots: string[] = [];
  const snapshot = async () => {
    snapshots.push(
      client
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('parent', 'child') ORDER BY name",
        )
        .all()
        .map((table) => table.name)
        .join(","),
    );
    return "nimbus-20260101T000000Z.sqlite";
  };
  try {
    // A new database has nothing to protect.
    await upgradeDatabase(client, snapshot, { migrationsFolder: first });
    // Nothing pending.
    await upgradeDatabase(client, snapshot, { migrationsFolder: first });
    expect(snapshots).toEqual([]);
    await upgradeDatabase(client, snapshot, { migrationsFolder: both });
    // Taken before the pending migration ran.
    expect(snapshots).toEqual(["parent"]);
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(both, { recursive: true, force: true });
  }
});

test("a database with tables but no migration history is snapshotted before migrating", async () => {
  // The original file manager created its schema with db:push, without history rows.
  client.run("CREATE TABLE user (id text PRIMARY KEY)");
  client.run("INSERT INTO user VALUES ('existing')");
  const folder = await migrationsFixture([
    "CREATE TABLE IF NOT EXISTS parent (id text PRIMARY KEY);",
  ]);
  try {
    let snapshots = 0;
    await upgradeDatabase(client, async () => `nimbus-${++snapshots}.sqlite`, {
      migrationsFolder: folder,
    });
    expect(snapshots).toBe(1);
    // An empty history table does not make a populated database new either.
    client.run('DELETE FROM "__drizzle_migrations"');
    await upgradeDatabase(client, async () => `nimbus-${++snapshots}.sqlite`, {
      migrationsFolder: folder,
    });
    expect(snapshots).toBe(2);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("pending migrations are not applied when the snapshot before them fails", async () => {
  const parent = "CREATE TABLE parent (id text PRIMARY KEY);";
  const child = "CREATE TABLE child (id text PRIMARY KEY);";
  const first = await migrationsFixture([parent]);
  const both = await migrationsFixture([parent, child]);
  try {
    migrateDatabase(client, { migrationsFolder: first });
    const failing = async (): Promise<string> => {
      throw new Error("No space left on device");
    };
    await expect(
      upgradeDatabase(client, failing, { migrationsFolder: both }),
    ).rejects.toThrow("database is unchanged");
    expect(
      client.query("SELECT count(*) AS n FROM __drizzle_migrations").get(),
    ).toEqual({ n: 1 });
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(both, { recursive: true, force: true });
  }
});

test("connections enforce foreign keys after migrating", () => {
  migrateDatabase(client);
  expect(() =>
    client.run(
      "INSERT INTO nimbus_group_member (group_id, user_id) VALUES ('missing', 'missing')",
    ),
  ).toThrow("FOREIGN KEY constraint failed");
});

test("upgrading the original schema retains users and sessions and promotes its oldest account", async () => {
  await runMigration("0000_dusty_prima.sql");
  client.run(
    "INSERT INTO user (id, name, email, created_at) VALUES ('older', 'Original owner', 'older@example.test', 100), ('newer', 'Existing member', 'newer@example.test', 200)",
  );
  client.run(
    "INSERT INTO session (id, expires_at, token, updated_at, user_id) VALUES ('session', 9999999999999, 'existing-session', 100, 'older')",
  );
  migrateDatabase(client);
  expect(
    client
      .query("SELECT id, name, role, banned FROM user ORDER BY created_at")
      .values(),
  ).toEqual([
    ["older", "Original owner", "admin", 0],
    ["newer", "Existing member", "user", 0],
  ]);
  expect(
    client.query("SELECT token, impersonated_by FROM session").values(),
  ).toEqual([["existing-session", null]]);
  client.run("INSERT INTO nimbus_group (id, name) VALUES ('group', 'Team')");
});

test("upgrading discards inode-keyed version records, which cannot be mapped to paths", async () => {
  const files = (await readdir(migrationsFolder))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const pathKeyed = files.findIndex((name) => name.includes("path_keyed"));
  for (const name of files.slice(0, pathKeyed)) await runMigration(name);
  client.run(
    "INSERT INTO nimbus_file_version (id, file_key, name, size, modified_at, archived_at) VALUES ('v', '123:456', 'a.txt', 1, 1, 1)",
  );
  for (const name of files.slice(pathKeyed)) await runMigration(name);
  expect(
    client.query("SELECT count(*) AS n FROM nimbus_file_version").get(),
  ).toEqual({ n: 0 });
  client.run(
    "INSERT INTO nimbus_file_version (id, path, name, size, modified_at, archived_at) VALUES ('w', 'docs/a.txt', 'a.txt', 1, 1, 1)",
  );
});

test("upgrading keeps folders ungrouped for an account that had turned grouping by type off", async () => {
  const files = (await readdir(migrationsFolder))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const grouping = files.findIndex((name) => name.includes("list_grouping"));
  for (const name of files.slice(0, grouping)) await runMigration(name);
  client.run(
    "INSERT INTO user (id, name, email, role) VALUES ('sam', 'Sam', 'sam@example.test', 'admin'), ('alex', 'Alex', 'alex@example.test', 'user')",
  );
  client.run(
    "INSERT INTO nimbus_user_preferences (user_id, view, sort_field, sort_direction, group_by_type) VALUES ('sam', 'list', 'name', 'asc', 0), ('alex', 'list', 'name', 'asc', 1)",
  );
  for (const name of files.slice(grouping)) await runMigration(name);
  expect(
    client
      .query(
        "SELECT user_id, group_lists, list_grouping FROM nimbus_user_preferences ORDER BY user_id",
      )
      .values(),
  ).toEqual([
    ["alex", 1, "{}"],
    ["sam", 1, '{"files":"none"}'],
  ]);
});

test("upgrading gives each existing public link its one path as its only target", async () => {
  const files = (await readdir(migrationsFolder))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const targets = files.findIndex((name) => name.includes("multi_target"));
  for (const name of files.slice(0, targets)) await runMigration(name);
  client.run(
    "INSERT INTO user (id, name, email, role) VALUES ('sam', 'Sam', 'sam@example.test', 'admin')",
  );
  client.run(
    "INSERT INTO nimbus_share (id, token, path, created_by, created_at, mode, max_downloads, download_count) VALUES ('one', 't1', 'docs/report.pdf', 'sam', 1, 'view', 3, 2), ('two', 't2', '', 'sam', 2, 'download', NULL, 0)",
  );
  for (const name of files.slice(targets)) await runMigration(name);
  expect(
    client
      .query(
        "SELECT s.id, t.path, s.mode, s.max_downloads, s.download_count FROM nimbus_share s JOIN nimbus_share_target t ON t.share_id = s.id ORDER BY s.id",
      )
      .values(),
  ).toEqual([
    ["one", "docs/report.pdf", "view", 3, 2],
    ["two", "", "download", null, 0],
  ]);
});

test("the schema declares every table the migrations create", () => {
  migrateDatabase(client);
  const created = client
    .query<{ name: string }, [string]>(
      // The migrator's own bookkeeping: Drizzle's history, and what each migration's safety was.
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('__drizzle_migrations', ?) ORDER BY name",
    )
    .all(safetyTable)
    .map((table) => table.name);
  const declared = Object.values(schema)
    .filter((value) => is(value, SQLiteTable))
    .map((table): string => getTableName(table))
    .sort();
  expect(declared).toEqual(created);
});

test("the access epoch keeps a single row, in the migrations and the schema", () => {
  migrateDatabase(client);
  expect(() =>
    client.run("INSERT INTO nimbus_access_epoch (id, value) VALUES (1, 0)"),
  ).toThrow("CHECK constraint failed");
  expect(
    getTableConfig(schema.accessEpoch).checks.map((check) => check.name),
  ).toEqual(["nimbus_access_epoch_single_row"]);
});

test("the session epoch keeps a single row, and moves when a session or an account is written or goes", () => {
  migrateDatabase(client);
  expect(() =>
    client.run("INSERT INTO nimbus_session_epoch (id, value) VALUES (1, 0)"),
  ).toThrow("CHECK constraint failed");
  expect(
    getTableConfig(schema.sessionEpoch).checks.map((check) => check.name),
  ).toEqual(["nimbus_session_epoch_single_row"]);
  const epoch = () =>
    client
      .query<{ value: number }, []>(
        "SELECT value FROM nimbus_session_epoch WHERE id = 0",
      )
      .get()?.value;
  const now = Date.now();
  client.run(
    "INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES ('alex', 'Alex', 'alex@example.test', 'admin', ?, ?), ('sam', 'Sam', 'sam@example.test', 'user', ?, ?)",
    [now, now, now, now],
  );
  client.run(
    "INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES ('s1', 't1', 'sam', ?, ?, ?), ('s2', 't2', 'sam', ?, ?, ?)",
    [now + 60_000, now, now, now + 60_000, now, now],
  );
  // Each inserted row counts, so a REPLACE, which deletes without delete triggers, does too.
  expect(epoch()).toBe(4);
  client.run("UPDATE session SET expires_at = ? WHERE id = 's1'", [now]);
  expect(epoch()).toBe(5);
  client.run("DELETE FROM session WHERE id = 's1'");
  expect(epoch()).toBe(6);
  client.run("UPDATE user SET role = 'admin' WHERE id = 'sam'");
  expect(epoch()).toBe(7);
  client.run(
    "REPLACE INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES ('s2', 't2', 'sam', ?, ?, ?)",
    [now, now, now],
  );
  expect(epoch()).toBe(8);
  // The account and, through its foreign key, its remaining session.
  client.run("DELETE FROM user WHERE id = 'sam'");
  expect(epoch()).toBeGreaterThan(8);
});
