import type { Database as SQLite } from "bun:sqlite";
import { and, desc, eq, lt } from "drizzle-orm";
import {
  fileActivitySchema,
  type FileActivity,
  type RecordedActivity,
} from "@nimbus/api/file-activity";
import type { Database } from "./db";
import { fileActivity, fileIdentities } from "./db/schema";

const claimIdentity =
  "INSERT INTO nimbus_file_identity (path) VALUES (?1) ON CONFLICT (path) DO NOTHING";
const insertEvent =
  "INSERT INTO nimbus_file_activity (file_id, at, action, actor_id, actor_label, details) SELECT id, ?2, ?3, ?4, ?5, ?6 FROM nimbus_file_identity WHERE path = ?1";

/**
 * Write events, each under the identity of the item at its path, creating identities as needed.
 * Prepared statements on the raw connection, so it runs inside whatever transaction is open on
 * it: a batch costs one commit.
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
async function list(
  database: Database,
  path: string,
  { before, limit }: { before?: number; limit: number },
) {
  const rows = await database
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
    .limit(limit + 1);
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
}

/** Delete events older than `cutoff`, a few hundred at a time; see purgeAuditEvents. */
async function purge(database: Database, cutoff: number, budgetMs = 2_000) {
  const started = performance.now();
  let removed = 0;
  const statement = database.$client.query<unknown, [number]>(
    "DELETE FROM nimbus_file_activity WHERE id IN (SELECT id FROM nimbus_file_activity WHERE at < ?1 ORDER BY at LIMIT 200)",
  );
  while (performance.now() - started < budgetMs) {
    const deleted = statement.run(cutoff).changes;
    removed += deleted;
    if (deleted < 200) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return removed;
}

/** The writer installed with `setActivitySink` at startup. */
const sink = (database: Database) => async (events: RecordedActivity[]) => {
  database.transaction(() => write(database.$client, events));
};

export const FileActivityStore = {
  write,
  list,
  purge,
  sink,
} as const;
