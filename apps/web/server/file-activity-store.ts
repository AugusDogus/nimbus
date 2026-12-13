import * as Effect from "effect/Effect";
import { yieldToRequests } from "./audit-log";
import { purgeBefore } from "./implementation/audit-retention";
import { check, io, runDrive } from "@nimbus/api/drive-runtime";
import type { Database as SQLite } from "bun:sqlite";
import { and, desc, eq, lt } from "drizzle-orm";
import {
  FileActivityQueue,
  fileActivitySchema,
  type FileActivity,
  type RecordedActivity,
} from "@nimbus/api/file-activity";
import type { Database } from "./db";
import {
  GroupCommit,
  type Synchronous,
  type Transaction,
} from "./db/group-commit";
import { atOrUnder, relocated } from "./db/path-prefix";
import { fileActivity, fileIdentities } from "./db/schema";

/** A drizzle transaction, or the database itself, on the connection `write` uses. */
type Writer = Pick<Database, "delete" | "update">;

const claimIdentity =
  "INSERT INTO nimbus_file_identity (path) VALUES (?1) ON CONFLICT (path) DO NOTHING";
const insertEvent =
  "INSERT INTO nimbus_file_activity (file_id, at, action, actor_id, actor_label, details) SELECT id, ?2, ?3, ?4, ?5, ?6 FROM nimbus_file_identity WHERE path = ?1";

/**
 * Write events, each under the identity of the item at its path, creating identities as needed.
 * Prepared statements on the raw connection, so it runs inside whatever transaction is open on
 * it: a batch costs one commit, and a move writes the queue before it relocates identities.
 */
function write(client: SQLite, events: readonly RecordedActivity[]) {
  if (!events.length) return;
  const identity = client.query<unknown, [string]>(claimIdentity);
  const event = client.query<
    unknown,
    [string, number, string, string | null, string | null, string | null]
  >(insertEvent);
  for (const { path, actor, activity, at } of events) {
    const { action, ...details } = activity;
    identity.run(path);
    event.run(
      path,
      at,
      action,
      actor.type === "user" ? actor.id : null,
      actor.type === "user" ? actor.name.slice(0, 320) : null,
      Object.keys(details).length ? JSON.stringify(details) : null,
    );
  }
}

/**
 * Run `body` in a transaction that first writes the queued events, so events about an item land
 * under its identity before `body` moves identities by path. It commits together with other
 * writes started meanwhile (see GroupCommit); if it fails, the events go back to the queue.
 */
async function withQueued<T>(
  database: Database,
  body: (tx: Transaction) => Synchronous<T>,
): Promise<T> {
  // Taken when the transaction runs, not before, so every event recorded until then is written.
  let queued: RecordedActivity[] = [];
  try {
    return await GroupCommit.of(database).run((tx) => {
      queued = FileActivityQueue.take();
      try {
        write(database.$client, queued);
        return body(tx);
      } catch (error) {
        // Back before the next write in this transaction takes the queue.
        FileActivityQueue.giveBack(queued);
        queued = [];
        throw error;
      }
    });
  } catch (error) {
    FileActivityQueue.giveBack(queued);
    throw error;
  }
}

/** Move identities at or under `from` to `to`, dropping any left at or under the vacant `to`. */
function relocate(tx: Writer, from: string, to: string) {
  tx.delete(fileIdentities).where(atOrUnder(fileIdentities.path, to)).run();
  tx.update(fileIdentities)
    .set({ path: relocated(fileIdentities.path, from, to) })
    .where(atOrUnder(fileIdentities.path, from))
    .run();
}

/** End the identities, and so the histories, of items at or under `path`. */
function drop(tx: Writer, path: string) {
  tx.delete(fileIdentities).where(atOrUnder(fileIdentities.path, path)).run();
}

/** One event as stored, its actor as recorded then. */
export type StoredActivity = {
  id: number;
  at: number;
  actor: { type: "user"; id: string; label: string } | { type: "link" };
  activity: FileActivity;
};

/**
 * The newest events of the item at `path`, before event `before` when given: `limit` of them,
 * and whether there are more. Rows this release cannot read are skipped.
 */
const listEffect = Effect.fn("FileActivityStore.list")(function* (
  database: Database,
  path: string,
  { before, limit }: { before?: number; limit: number },
) {
  const rows = yield* io("read file activity", async () =>
    database
      .select({
        id: fileActivity.id,
        at: fileActivity.at,
        action: fileActivity.action,
        actorId: fileActivity.actorId,
        actorLabel: fileActivity.actorLabel,
        details: fileActivity.details,
      })
      .from(fileActivity)
      .innerJoin(fileIdentities, eq(fileIdentities.id, fileActivity.fileId))
      .where(
        and(
          eq(fileIdentities.path, path),
          before === undefined ? undefined : lt(fileActivity.id, before),
        ),
      )
      .orderBy(desc(fileActivity.id))
      .limit(limit + 1),
  );
  const events: StoredActivity[] = [];
  for (const row of rows.slice(0, limit)) {
    const parsed = fileActivitySchema.safeParse({
      ...row.details,
      action: row.action,
    });
    if (!parsed.success) continue;
    events.push({
      id: row.id,
      at: row.at,
      actor:
        row.actorId === null
          ? { type: "link" }
          : { type: "user", id: row.actorId, label: row.actorLabel ?? "" },
      activity: parsed.data,
    });
  }
  return { events, more: rows.length > limit };
});

const list = (...args: Parameters<typeof listEffect>) =>
  runDrive(listEffect(...args));

/** Delete events older than `cutoff`, a few hundred at a time; see purgeAuditEvents. */
const purgeEffect = Effect.fn("FileActivityStore.purge")(function* (
  database: Database,
  cutoff: number,
  budgetMs: number = 2_000,
) {
  const statement = yield* check("prepare file activity purge", () =>
    database.$client.query<unknown, [number, number]>(
      "DELETE FROM nimbus_file_activity WHERE id IN (SELECT id FROM nimbus_file_activity WHERE at < ?1 ORDER BY at LIMIT ?2)",
    ),
  );
  return yield* purgeBefore(
    cutoff,
    budgetMs,
    (before, limit) =>
      check("purge file activity", () => statement.run(before, limit).changes),
    yieldToRequests,
  );
});

const purge = (...args: Parameters<typeof purgeEffect>) =>
  runDrive(purgeEffect(...args));

/** The writer installed with `setActivitySink` at startup. */
const sink = (database: Database) => async (events: RecordedActivity[]) => {
  database.transaction(() => write(database.$client, events));
};

export const FileActivityStore = {
  write,
  withQueued,
  relocate,
  drop,
  list,
  listEffect,
  purge,
  purgeEffect,
  sink,
} as const;
