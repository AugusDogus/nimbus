import type { Database as SQLite } from "bun:sqlite";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { flushActivity } from "@nimbus/api/file-activity";
import { FileMutations } from "@nimbus/api/file-mutations";
import { FileVersions } from "@nimbus/api/file-versions";
import { z } from "zod";
import {
  AuditActivity,
  type AuditRow,
  type AuditSnapshot,
  type PlannedEvent,
  type SkipReason,
} from "./audit-activity";

/**
 * Earlier history for items that existed before file activity was recorded, read once from the
 * audit log (see AuditActivity) into the history the preview's Activity section shows.
 *
 * It runs in the background after startup. The first run claims a row in
 * `nimbus_activity_backfill` with the time history began and an id offset. Each event takes the
 * id of its audit event less that offset, below zero and so before every recorded event, which
 * also makes writing it again a no-op. Batches are written in one transaction each, with the
 * row's progress, while the paths they write to are held against moves; a run stopped part way
 * resumes after the last batch it wrote. Once done, the row says so, and later starts read
 * nothing else.
 */

export type BackfillOutcome =
  | { kind: "done-before" }
  | { kind: "stopped" }
  | {
      kind: "finished";
      written: number;
      skipped: Partial<Record<SkipReason | "missing", number>>;
      ms: number;
    };

type Marker = {
  cutoff: number;
  idOffset: number;
  nextAuditId: number;
  finishedAt: number | null;
};

const readMarker = (client: SQLite) =>
  client
    .query<Marker, []>(
      "SELECT cutoff, id_offset AS idOffset, next_audit_id AS nextAuditId, finished_at AS finishedAt FROM nimbus_activity_backfill WHERE id = 0",
    )
    .get();

/**
 * The row, claimed now if no run has yet: history began at its first recorded event (each
 * action read here records its history event first, so its audit event is never earlier), or
 * now if it has none.
 */
function claimMarker(client: SQLite): Marker {
  client.run(
    `INSERT OR IGNORE INTO nimbus_activity_backfill (id, cutoff, id_offset)
     SELECT 0,
       coalesce((SELECT min(at) FROM nimbus_file_activity WHERE id > 0), ?1),
       coalesce((SELECT max(id) FROM nimbus_audit_event), 0) + 1`,
    [Date.now()],
  );
  const marker = readMarker(client);
  if (!marker)
    throw new Error(
      "Nimbus could not claim the row that tracks reading earlier file history from the audit log (nimbus_activity_backfill, id 0). Nothing was read; it is retried at the next start.",
    );
  return marker;
}

const detachedSchema = z.object({
  shares: z
    .array(z.object({ id: z.string(), path: z.string(), mode: z.string() }))
    .catch([]),
  grants: z
    .array(
      z.object({
        subjectType: z.string(),
        subjectId: z.string(),
        path: z.string(),
      }),
    )
    .catch([]),
});

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;

const yieldToRequests = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

/** Everything `AuditActivity.plan` reads, a table at a time so no read holds requests up long. */
async function snapshotOf(
  client: SQLite,
  cutoff: number,
): Promise<AuditSnapshot> {
  const actions = AuditActivity.readActions;
  const audit = client
    .query<Omit<AuditRow, "details"> & { details: string | null }, string[]>(
      `SELECT id, at, action, actor_type AS actorType, actor_id AS actorId, actor_label AS actorLabel, target_id AS targetId, target_label AS targetLabel, details FROM nimbus_audit_event WHERE action IN (${actions.map(() => "?").join(", ")}) ORDER BY id`,
    )
    .all(...actions)
    .map((row) => ({ ...row, details: record(parseJson(row.details)) }));
  await yieldToRequests();
  const shares = client
    .query<{ id: string; path: string; mode: string }, []>(
      "SELECT id, path, mode FROM nimbus_share",
    )
    .all();
  const trash = client
    .query<
      { id: string; path: string; deletedAt: number; detached: string },
      []
    >(
      "SELECT id, path, deleted_at AS deletedAt, detached_access AS detached FROM nimbus_trash",
    )
    .all()
    .map(({ detached, ...item }) => {
      const parsed = detachedSchema.safeParse(parseJson(detached));
      return {
        ...item,
        ...(parsed.success ? parsed.data : { shares: [], grants: [] }),
      };
    });
  const versions = client
    .query<{ id: string; path: string }, []>(
      `SELECT id, path FROM nimbus_file_version WHERE id IN (
         SELECT json_extract(details, '$.versionId') FROM nimbus_audit_event
         WHERE action = 'version.restored' AND json_valid(details))`,
    )
    .all();
  const grants = client
    .query<{ subjectType: string; subjectId: string; path: string }, []>(
      "SELECT subject_type AS subjectType, subject_id AS subjectId, path FROM nimbus_grant",
    )
    .all();
  const accounts = new Map(
    client
      .query<{ id: string; name: string; email: string }, []>(
        "SELECT id, name, email FROM user",
      )
      .all()
      .map((user) => [user.id, user.name.trim() || user.email]),
  );
  const groups = new Set(
    client
      .query<{ id: string }, []>("SELECT id FROM nimbus_group")
      .all()
      .map((group) => group.id),
  );
  await yieldToRequests();
  const identityEvents = client
    .query<
      {
        fileId: number;
        path: string;
        id: number;
        at: number;
        action: string;
        details: string | null;
      },
      []
    >(
      `SELECT a.file_id AS fileId, i.path, a.id, a.at, a.action, a.details
       FROM nimbus_file_activity a JOIN nimbus_file_identity i ON i.id = a.file_id
       WHERE a.id > 0 AND a.action IN ('renamed', 'moved', 'uploaded', 'copied')
       ORDER BY a.file_id, a.id DESC`,
    )
    .all()
    .map((row) => ({ ...row, details: record(parseJson(row.details)) }));
  return {
    audit,
    cutoff,
    shares,
    trash,
    versions,
    grants,
    accounts,
    groups,
    identityEvents,
  };
}

const trashRoot = FileVersions.trashLocation("");

/** A path history may be written to: in the drive, or an item's place in trash. */
const writable = (at: string) =>
  at !== "" &&
  !path.posix.isAbsolute(at) &&
  path.posix.normalize(at) === at &&
  !at.startsWith("../") &&
  (at.startsWith(trashRoot)
    ? at.length > trashRoot.length
    : at !== ".nimbus" && !at.startsWith(".nimbus/"));

/** The scope a write to `at` holds: its trash item, or the drive path. */
const scopeOf = (at: string) =>
  at.startsWith(trashRoot)
    ? FileMutations.trashScope(at.slice(trashRoot.length).split("/")[0] ?? "")
    : FileMutations.driveScope(at);

const claimIdentity =
  "INSERT INTO nimbus_file_identity (path) VALUES (?1) ON CONFLICT (path) DO NOTHING";
const insertEvent =
  "INSERT OR IGNORE INTO nimbus_file_activity (id, file_id, at, action, actor_id, actor_label, details) SELECT ?1, id, ?3, ?4, ?5, ?6, ?7 FROM nimbus_file_identity WHERE path = ?2";

/**
 * Write one batch: only to items still there, with their paths held so none moves between the
 * check and the write. Returns how many were written and how many were no longer there.
 */
async function writeBatch(
  client: SQLite,
  dataRoot: string,
  marker: Marker,
  batch: readonly PlannedEvent[],
  next: number,
) {
  const paths = [...new Set(batch.map((event) => event.path))];
  const scopes = paths.map(scopeOf);
  const advance = () =>
    client.run(
      "UPDATE nimbus_activity_backfill SET next_audit_id = ?1 WHERE id = 0",
      [next],
    );
  const [first, ...rest] = scopes;
  if (!first) {
    advance();
    return { written: 0, missing: 0 };
  }
  return FileMutations.holdScopes([first, ...rest], async () => {
    const present = new Set<string>();
    await Promise.all(
      paths.map(async (at) => {
        if (await lstat(path.join(dataRoot, at)).catch(() => null))
          present.add(at);
      }),
    );
    let written = 0;
    const identity = client.query<unknown, [string]>(claimIdentity);
    const event = client.query<
      unknown,
      [number, string, number, string, string, string, string | null]
    >(insertEvent);
    client.transaction(() => {
      for (const planned of batch) {
        if (!present.has(planned.path)) continue;
        const { action, ...details } = planned.activity;
        identity.run(planned.path);
        written += event.run(
          planned.auditId - marker.idOffset,
          planned.path,
          planned.at,
          action,
          planned.actor.id,
          planned.actor.name.slice(0, 320),
          Object.keys(details).length ? JSON.stringify(details) : null,
        ).changes;
      }
      advance();
    })();
    return {
      written,
      missing: batch.filter((planned) => !present.has(planned.path)).length,
    };
  });
}

/** Read earlier history from the audit log, unless that was done; see the module comment. */
async function run(
  client: SQLite,
  options: {
    dataRoot: string;
    batchSize?: number;
    /** Checked before each batch: a server that is stopping ends the run there. */
    shouldStop?: () => boolean;
  },
): Promise<BackfillOutcome> {
  const started = performance.now();
  const earlier = readMarker(client);
  if (earlier && earlier.finishedAt !== null) return { kind: "done-before" };
  // Events still queued belong to history already; the cutoff must count them.
  await flushActivity();
  const marker = claimMarker(client);
  if (marker.finishedAt !== null) return { kind: "done-before" };
  const plan = AuditActivity.plan(await snapshotOf(client, marker.cutoff));
  await yieldToRequests();
  const skipped: Partial<Record<SkipReason | "missing", number>> = {
    ...plan.skipped,
  };
  const pending = plan.events
    .filter((event) => event.auditId >= marker.nextAuditId)
    .filter((event) => {
      if (writable(event.path)) return true;
      skipped.unreadable = (skipped.unreadable ?? 0) + 1;
      return false;
    });
  const size = options.batchSize ?? 500;
  let written = 0;
  for (let index = 0; index < pending.length; index += size) {
    if (options.shouldStop?.()) return { kind: "stopped" };
    const batch = pending.slice(index, index + size);
    const last = batch.at(-1);
    if (!last) break;
    const result = await writeBatch(
      client,
      options.dataRoot,
      marker,
      batch,
      last.auditId + 1,
    );
    written += result.written;
    if (result.missing)
      skipped.missing = (skipped.missing ?? 0) + result.missing;
    await yieldToRequests();
  }
  client.run(
    "UPDATE nimbus_activity_backfill SET next_audit_id = ?1, finished_at = ?2 WHERE id = 0",
    [marker.idOffset, Date.now()],
  );
  return {
    kind: "finished",
    written,
    skipped,
    ms: Math.round(performance.now() - started),
  };
}

export const ActivityBackfill = { run } as const;
