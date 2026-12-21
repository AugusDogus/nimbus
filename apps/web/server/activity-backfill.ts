import { yieldToRequests } from "./audit-log";
import type { Database as SQLite } from "bun:sqlite";
import { lstat } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, io } from "@nimbus/api/drive-runtime";
import * as Backfill from "./implementation/activity-backfill";
import { FileMutations, withScopes } from "@nimbus/api/file-mutations";
import { flushActivityEffect } from "@nimbus/api/file-activity";
import { FileVersions } from "@nimbus/api/file-versions";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import {
  Details,
  Shares,
  ShareTargets,
  Grants,
  MissingBackfillMarker,
} from "./contracts/activity-backfill";
import {
  AuditActivity,
  type AuditRow,
  type AuditSnapshot,
  type PlannedEvent,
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

export type { BackfillOutcome } from "./implementation/activity-backfill";

const readMarker = (client: SQLite) =>
  client
    .query<Backfill.Marker, []>(
      "SELECT cutoff, id_offset AS idOffset, next_audit_id AS nextAuditId, finished_at AS finishedAt FROM nimbus_activity_backfill WHERE id = 0",
    )
    .get();

/**
 * The row, claimed now if no run has yet: history began at its first recorded event (each
 * action read here records its history event first, so its audit event is never earlier), or
 * now if it has none.
 */
function claimMarker(client: SQLite, now: number): Backfill.Marker {
  client.run(
    `INSERT OR IGNORE INTO nimbus_activity_backfill (id, cutoff, id_offset)
     SELECT 0,
       coalesce((SELECT min(at) FROM nimbus_file_activity WHERE id > 0), ?1),
       coalesce((SELECT max(id) FROM nimbus_audit_event), 0) + 1`,
    [now],
  );
  const marker = readMarker(client);
  if (!marker)
    throw new MissingBackfillMarker({
      message:
        "Nimbus could not claim the row that tracks reading earlier file history from the audit log (nimbus_activity_backfill, id 0). Nothing was read; it is retried at the next start.",
    });
  return marker;
}

const decodeDetails = Schema.decodeUnknownOption(Details);
const decodeShares = Schema.decodeUnknownOption(Shares);
const decodeShareTargets = Schema.decodeUnknownOption(ShareTargets);

/** Each detached link at its path in trash: its own, or its first detached target's. */
function detachedShares(shares: unknown, targets: unknown) {
  const paths = Option.getOrElse(decodeShareTargets(targets), () => []);
  return Option.getOrElse(decodeShares(shares), () => []).flatMap((share) => {
    const path =
      share.path ?? paths.find((target) => target.shareId === share.id)?.path;
    return path === undefined ? [] : [{ id: share.id, path, mode: share.mode }];
  });
}
const decodeGrants = Schema.decodeUnknownOption(Grants);

/** Everything `AuditActivity.plan` reads, a table at a time so no read holds requests up long. */
const snapshotOf = Effect.fn("ActivityBackfill.snapshot")(function* (
  client: SQLite,
  cutoff: number,
) {
  const actions = AuditActivity.readActions;
  const audit = yield* check("read audit trail", () =>
    client
      .query<Omit<AuditRow, "details"> & { details: string | null }, string[]>(
        `SELECT id, at, action, actor_type AS actorType, actor_id AS actorId, actor_label AS actorLabel, target_id AS targetId, target_label AS targetLabel, details FROM nimbus_audit_event WHERE action IN (${actions.map(() => "?").join(", ")}) ORDER BY id`,
      )
      .all(...actions)
      .map((row) => ({
        ...row,
        details: Option.getOrNull(decodeDetails(row.details)),
      })),
  );
  yield* yieldToRequests;
  const records = yield* check("read activity records", () => {
    const shares = client
      .query<{ id: string; path: string; mode: string }, []>(
        // A link with several targets is followed at its first.
        "SELECT s.id AS id, min(t.path) AS path, s.mode AS mode FROM nimbus_share s JOIN nimbus_share_target t ON t.share_id = s.id GROUP BY s.id",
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
        const parsed = Option.getOrNull(decodeDetails(detached));
        return {
          ...item,
          shares: detachedShares(parsed?.shares, parsed?.shareTargets),
          grants: Option.getOrElse(decodeGrants(parsed?.grants), () => []),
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
    return { shares, trash, versions, grants, accounts, groups };
  });
  yield* yieldToRequests;
  const identityEvents = yield* check("read identity events", () =>
    client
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
      .map((row) => ({
        ...row,
        details: Option.getOrNull(decodeDetails(row.details)),
      })),
  );
  return {
    audit,
    cutoff,
    ...records,
    identityEvents,
  } satisfies AuditSnapshot;
});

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
const writeBatch = Effect.fn("ActivityBackfill.writeBatch")(function* (
  client: SQLite,
  dataRoot: string,
  marker: Backfill.Marker,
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
    yield* check("advance backfill cursor", advance);
    return { written: 0, missing: 0 };
  }
  return yield* withScopes(
    [first, ...rest],
    Effect.gen(function* () {
      const present = new Set<string>();
      yield* Effect.forEach(
        paths,
        (at) =>
          io("check backfill target", () =>
            lstat(path.join(dataRoot, at)),
          ).pipe(
            Effect.tap(() => Effect.sync(() => present.add(at))),
            Effect.ignore,
          ),
        { concurrency: "unbounded", discard: true },
      );
      return yield* check("commit file history and advance cursor", () => {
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
    }),
  );
});

const layer = (client: SQLite) =>
  Layer.succeed(Backfill.Store, {
    flush: flushActivityEffect,
    marker: check("read backfill cursor", () => readMarker(client)),
    claim: (now) =>
      check("claim backfill cursor", () => claimMarker(client, now)),
    snapshot: (cutoff) => snapshotOf(client, cutoff),
    writable,
    write: (root, marker, batch, next) =>
      writeBatch(client, root, marker, batch, next),
    pause: yieldToRequests,
    finish: (offset, now) =>
      check("complete file history backfill", () => {
        client.run(
          "UPDATE nimbus_activity_backfill SET next_audit_id = ?1, finished_at = ?2 WHERE id = 0",
          [offset, now],
        );
      }),
  });

const runEffect = (client: SQLite, options: Backfill.Options) =>
  Backfill.run(options).pipe(Effect.provide(layer(client)));
const run = (client: SQLite, options: Backfill.Options) =>
  runEffect(client, options).pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );

export const ActivityBackfill = { run, runEffect } as const;
