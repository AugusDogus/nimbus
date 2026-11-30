import { Database as SQLite, type SQLQueryBindings } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema";

/** Drizzle over the database, with the underlying client for statements prepared once. */
export type Database = BunSQLiteDatabase<typeof schema> & { $client: SQLite };

/**
 * Statements bun keeps compiled per connection, for all of them (bun reads it from the base
 * class). Its default of 20 is far fewer than the distinct statements Nimbus runs, so they
 * would keep pushing each other out.
 */
SQLite.MAX_QUERY_CACHE_SIZE = 1_000;

/**
 * A connection whose `prepare` without bindings returns the statement compiled for that SQL
 * before, as `query` does. Drizzle prepares every statement it runs this way, and compiling them
 * afresh each time was a large share of a busy server's CPU. Sharing one is safe: every run binds
 * its own values and finishes before the next starts, and nothing here finalizes statements.
 * With bindings, a statement is the caller's own, as before.
 */
class Connection extends SQLite {
  override prepare<
    ReturnType,
    ParamsType extends SQLQueryBindings | SQLQueryBindings[],
  >(sql: string, params?: ParamsType) {
    return params === undefined
      ? this.query<ReturnType, ParamsType>(sql)
      : super.prepare<ReturnType, ParamsType>(sql, params);
  }
}

/**
 * Open a SQLite database with Nimbus's connection settings. Queries run in
 * process and synchronously; transactions must be synchronous callbacks.
 */
export function openDatabase(filename: string) {
  const sqlite = new Connection(filename, { create: true });
  // Waits for the separate backup and migration processes, never for this one.
  sqlite.run("PRAGMA busy_timeout = 5000");
  sqlite.run("PRAGMA foreign_keys = ON");
  return { sqlite, db: drizzle(sqlite, { schema }) };
}
