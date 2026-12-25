import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Database } from "./connection";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Insert rows in batches that stay below SQLite's bound-parameter limit. */
export function insertChunked<T extends SQLiteTable>(
  tx: Transaction,
  table: T,
  rows: readonly T["$inferInsert"][],
) {
  for (let start = 0; start < rows.length; start += 500)
    tx.insert(table)
      .values(rows.slice(start, start + 500))
      .run();
}
