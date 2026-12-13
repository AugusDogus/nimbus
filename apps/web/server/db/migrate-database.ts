import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DriveFailure, check, io } from "@nimbus/api/drive-runtime";
import type { Database as SQLite } from "bun:sqlite";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultMigrationsFolder = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);
/** Drizzle's history table, so databases migrated by drizzle-kit stay compatible. */
const historyTable = "__drizzle_migrations";
/**
 * Every migration a release knows, by Drizzle's timestamp, and whether that release declared it
 * safe beside an older server (drizzle/live-safe.json). An older release finds here whether a
 * migration it does not know was meant to run beside it (see MigrationGate.newerRelease).
 */
export const safetyTable = "nimbus_migration_safety";

const decodeSafety = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ safeBesideOlderServer: Schema.Array(Schema.Unknown) }),
  ),
);
const decodeJournal = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ entries: Schema.Array(Schema.Unknown) }),
  ),
);
const isTag = Schema.is(Schema.String);
const isMigration = Schema.is(
  Schema.Struct({ tag: Schema.String, when: Schema.Number }),
);

/** Missing or malformed safety declarations cannot authorize a live migration. */
function liveSafeTags(migrationsFolder: string) {
  try {
    const declared = decodeSafety(
      readFileSync(path.join(migrationsFolder, "live-safe.json"), "utf8"),
    );
    return new Set(declared.safeBesideOlderServer.filter(isTag));
  } catch {
    return new Set<string>();
  }
}

function journalOf(migrationsFolder: string) {
  try {
    const journal = decodeJournal(
      readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8"),
    );
    return journal.entries.filter(isMigration);
  } catch {
    return [];
  }
}

export type MigrationOptions = { migrationsFolder?: string };

/**
 * Migrations newer than the last one recorded, as Drizzle's migrator decides, and
 * whether the database already holds tables of its own. A database created by
 * db:push has tables but no history, so history alone does not tell.
 */
function migrationPlan(
  sqlite: SQLite,
  migrationsFolder: string,
): { pending: MigrationMeta[]; existing: boolean } {
  const migrations = readMigrationFiles({ migrationsFolder });
  const history = sqlite
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(historyTable);
  const last = history
    ? sqlite
        .query<{ created_at: number | string }, []>(
          `SELECT created_at FROM "${historyTable}" ORDER BY created_at DESC LIMIT 1`,
        )
        .get()
    : null;
  const existing =
    sqlite
      .query<{ name: string }, [string]>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> ? LIMIT 1",
      )
      .get(historyTable) !== null;
  if (!last) return { pending: migrations, existing };
  return {
    pending: migrations.filter(
      (migration) => Number(last.created_at) < migration.folderMillis,
    ),
    existing: true,
  };
}

export const upgradeDatabaseEffect = Effect.fn("Database.upgrade")(function* (
  sqlite: SQLite,
  snapshot: Effect.Effect<string, DriveFailure>,
  { migrationsFolder = defaultMigrationsFolder }: MigrationOptions = {},
) {
  const { pending, existing } = yield* check("plan database migrations", () =>
    migrationPlan(sqlite, migrationsFolder),
  );
  if (existing && pending.length) {
    const backup = yield* snapshot.pipe(
      Effect.mapError(
        (failure) =>
          new DriveFailure({
            operation: "back up database before migration",
            cause: new Error(
              `Nimbus did not apply ${pending.length} pending database migrations because the backup before them failed, so the database is unchanged. Free space or fix permissions in the config directory's backups folder, then restart.`,
              { cause: failure.cause },
            ),
          }),
      ),
    );
    yield* Console.info(
      `Nimbus backed up the database to ${backup} before applying ${pending.length} migrations.`,
    );
  }
  yield* check("apply database migrations", () =>
    migrateDatabase(sqlite, { migrationsFolder }),
  );
});

export function upgradeDatabase(
  sqlite: SQLite,
  snapshot: () => Promise<string>,
  options?: MigrationOptions,
) {
  return upgradeDatabaseEffect(
    sqlite,
    io("snapshot database", snapshot),
    options,
  ).pipe(
    Effect.mapError((failure) => failure.cause),
    Effect.runPromise,
  );
}

/**
 * Apply committed migrations in one transaction and switch to WAL. Foreign keys
 * are off while migrations run: SQLite ignores the pragma inside a transaction,
 * so a table rebuild would otherwise cascade deletes into child tables. They are
 * checked before COMMIT instead, so a violating migration is never recorded.
 */
export function migrateDatabase(
  sqlite: SQLite,
  { migrationsFolder = defaultMigrationsFolder }: MigrationOptions = {},
) {
  sqlite.run(
    `CREATE TABLE IF NOT EXISTS "${historyTable}" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`,
  );
  sqlite.run(
    `CREATE TABLE IF NOT EXISTS "${safetyTable}" (created_at integer PRIMARY KEY, tag text NOT NULL, live_safe integer NOT NULL, hash text)`,
  );
  const columns = sqlite
    .query<{ name: string }, []>(`PRAGMA table_info("${safetyTable}")`)
    .all();
  if (!columns.some((column) => column.name === "hash"))
    sqlite.run(`ALTER TABLE "${safetyTable}" ADD COLUMN hash text`);
  // Whether each migration is safe beside an older server, as the release that applies it
  // declares, with the hash of what it applied: written in the migration's own transaction,
  // once, and never rewritten by a later start.
  const safe = liveSafeTags(migrationsFolder);
  const tags = new Map(
    journalOf(migrationsFolder).map((entry) => [entry.when, entry.tag]),
  );
  const record = sqlite.prepare(
    `INSERT OR IGNORE INTO "${safetyTable}" (created_at, tag, live_safe, hash) VALUES (?, ?, ?, ?)`,
  );
  const { pending } = migrationPlan(sqlite, migrationsFolder);
  if (pending.length) {
    sqlite.run("PRAGMA foreign_keys = OFF");
    try {
      sqlite.run("BEGIN");
      try {
        for (const migration of pending) {
          for (const statement of migration.sql)
            if (statement.trim()) sqlite.run(statement);
          sqlite.run(
            `INSERT INTO "${historyTable}" ("hash", "created_at") VALUES (?, ?)`,
            [migration.hash, migration.folderMillis],
          );
          const tag = tags.get(migration.folderMillis) ?? "";
          record.run(
            migration.folderMillis,
            tag,
            safe.has(tag) ? 1 : 0,
            migration.hash,
          );
        }
        const violations = sqlite.query("PRAGMA foreign_key_check").all();
        if (violations.length)
          throw new Error(
            `Nimbus migrations would leave ${violations.length} rows that reference missing records, so they were rolled back and the database is unchanged. Nimbus will not start until this is fixed; report the failing migration with the output of "PRAGMA foreign_key_check".`,
          );
        sqlite.run("COMMIT");
      } catch (error) {
        sqlite.run("ROLLBACK");
        throw error;
      }
    } finally {
      sqlite.run("PRAGMA foreign_keys = ON");
    }
  }
  // WAL lets online backups read a snapshot while requests keep writing. The
  // mode is stored in the database file, so this applies to every connection.
  sqlite.run("PRAGMA journal_mode = WAL");
}
