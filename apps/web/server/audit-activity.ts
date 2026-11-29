import path from "node:path";
import { shareModeSchema, type ShareMode } from "@nimbus/api/drive-store";
import {
  fileActivitySchema,
  type FileActivity,
  type RecordedActivity,
} from "@nimbus/api/file-activity";
import { FileVersions } from "@nimbus/api/file-versions";

/**
 * Earlier history for items that existed before file activity was recorded, read from the
 * security audit trail: links made, changed and turned off, access given and removed, earlier
 * versions restored, and moves to and from Trash.
 *
 * The audit trail names an item by its path when it happened, and Nimbus recorded no rename or
 * move there, so a path alone does not say which item an event was about. An event is tied to
 * an item only along evidence of where that item went: a link's or version's record, which
 * follows its item; a link's path changing between its events; Trash ids; and the renames,
 * moves and uploads recorded since. An item is followed from the event's path forward in time
 * through each change at its path or a folder above it:
 *
 * - it went to Trash and came back, or is still there; emptied from Trash, it is gone;
 * - it was renamed or moved, at a known time, or between two known events;
 * - other content arrived at its path (an upload, a copy, a restore, a move): it is not the
 *   item there now;
 * - a link or access record on it disappeared without a recorded reason: where it went is
 *   unknown.
 *
 * Whatever leaves this unsure (an event between the two ends of a move, content arriving, a
 * record gone) is skipped, never attached by path to whatever is there now. Content replaced
 * outside Nimbus at the same path with no trace in Nimbus's records cannot be told apart; it
 * takes the earlier history as it takes the earlier links and access.
 */

/** An audit row, as `plan` reads it. */
export type AuditRow = {
  id: number;
  at: number;
  action: string;
  actorType: string;
  actorId: string | null;
  actorLabel: string | null;
  targetId: string | null;
  targetLabel: string | null;
  details: Record<string, unknown> | null;
};

/** A rename, move, upload or copy recorded since file activity began, with its item's path now. */
export type IdentityEventRow = {
  fileId: number;
  /** Where the item is now: a drive path or a place in trash. */
  path: string;
  id: number;
  at: number;
  action: string;
  details: Record<string, unknown> | null;
};

type Subject = { subjectType: string; subjectId: string };

/** What `plan` needs: the audit trail, the records that follow items, and the time history began. */
export type AuditSnapshot = {
  /** Audit rows of the actions `plan` reads (see `readActions`), any age, by id. */
  audit: readonly AuditRow[];
  /** Rows before this time are read into history; later ones were recorded there already. */
  cutoff: number;
  shares: readonly { id: string; path: string; mode: string }[];
  trash: readonly {
    id: string;
    path: string;
    deletedAt: number;
    shares: readonly { id: string; path: string; mode: string }[];
    grants: readonly (Subject & { path: string })[];
  }[];
  versions: readonly { id: string; path: string }[];
  grants: readonly (Subject & { path: string })[];
  /** Accounts that exist now, with the name history shows for them. */
  accounts: ReadonlyMap<string, string>;
  groups: ReadonlySet<string>;
  /** Renames, moves, uploads and copies (see IdentityEventRow), newest first per item. */
  identityEvents: readonly IdentityEventRow[];
};

/** Why an event was not read into history; see the module comment. */
export type SkipReason =
  | "unreadable"
  | "not-a-person"
  | "moved-meanwhile"
  | "replaced"
  | "record-vanished"
  | "trash-emptied";

/** An event to write: its item is at `path` now (a drive path or a place in trash). */
export type PlannedEvent = Omit<RecordedActivity, "actor"> & {
  auditId: number;
  /** The account that acted; the events read here were all made by one. */
  actor: { id: string; name: string };
};

export type AuditPlan = {
  events: PlannedEvent[];
  skipped: Partial<Record<SkipReason, number>>;
};

/** Actions `plan` reads: those it turns into history, and those that say where items went. */
const readActions = [
  "share.created",
  "share.updated",
  "share.revoked",
  "grant.added",
  "grant.removed",
  "version.restored",
  "trash.moved",
  "trash.restored",
] as const;

/** A point in time: milliseconds, then the audit or activity id, so events at one millisecond keep their order. */
type Key = readonly [at: number, seq: number];
const later = (a: Key, b: Key) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
const now: Key = [Number.POSITIVE_INFINITY, 0];
const keyOf = (row: { at: number; id: number }): Key => [row.at, row.id];

/**
 * Content left `from` for `to` (null: for somewhere unknown), or arrived at `to` from nowhere
 * (`from` null), at some point after `lo` and no later than `hi`; exactly at `hi` when they are
 * equal. Paths are drive paths or places in trash; a change covers what is under its path too.
 */
type Change = { from: string | null; to: string | null; lo: Key; hi: Key };

/** Where a followed item was from one time until another. */
type Stay = { at: string; since: Key; until: Key };

type Walk =
  | { kind: "found"; at: string; stays: Stay[] }
  | { kind: "lost"; reason: SkipReason; stays: Stay[] };

const trashPrefix = `${FileVersions.trashLocation("")}`;
const trashIdOf = (at: string) =>
  at.startsWith(trashPrefix)
    ? at.slice(trashPrefix.length).split("/")[0]
    : null;

/** `at` and the folders above it, nearest first; never the drive root. */
function regionsOf(at: string) {
  const regions: string[] = [];
  for (let current = at; current && current !== ".";) {
    regions.push(current);
    current = path.posix.dirname(current);
  }
  return regions;
}

const moved = (at: string, from: string, to: string) =>
  to + at.slice(from.length);

/** Changes, found by the paths they leave and arrive at. */
class Changes {
  private readonly leaving = new Map<string, Change[]>();
  private readonly arriving = new Map<string, Change[]>();

  add(change: Change) {
    for (const [index, key] of [
      [this.leaving, change.from],
      [this.arriving, change.to],
    ] as const) {
      if (key === null) continue;
      const list = index.get(key);
      if (list) list.push(change);
      else index.set(key, [change]);
    }
  }

  /**
   * Follow the item at `start` from `since` to now, through the earliest change at its path or a
   * folder above it each time, `except` the one that brought it there.
   */
  walk(
    start: string,
    since: Key,
    trashIds: ReadonlySet<string>,
    except: Change | null = null,
  ): Walk {
    let at = start;
    let from = since;
    let skip = except;
    const stays: Stay[] = [];
    for (;;) {
      let next: { change: Change; region: string; leaves: boolean } | null =
        null;
      for (const region of regionsOf(at))
        for (const leaves of [true, false]) {
          for (const change of (leaves ? this.leaving : this.arriving).get(
            region,
          ) ?? []) {
            if (change === skip || !later(change.hi, from)) continue;
            if (
              next === null ||
              later(next.change.lo, change.lo) ||
              (next.change.lo[0] === change.lo[0] &&
                next.change.lo[1] === change.lo[1] &&
                later(next.change.hi, change.hi))
            )
              next = { change, region, leaves };
          }
        }
      if (next === null) {
        stays.push({ at, since: from, until: now });
        const trashId = trashIdOf(at);
        return trashId !== null && !trashIds.has(trashId)
          ? { kind: "lost", reason: "trash-emptied", stays }
          : { kind: "found", at, stays };
      }
      const { change, region, leaves } = next;
      stays.push({ at, since: from, until: change.hi });
      if (change.to === null)
        return { kind: "lost", reason: "record-vanished", stays };
      // It happened at an unknown point around the time the item came here.
      if (later(from, change.lo))
        return { kind: "lost", reason: "moved-meanwhile", stays };
      if (!leaves) return { kind: "lost", reason: "replaced", stays };
      at = moved(at, region, change.to);
      from = change.hi;
      skip = change;
    }
  }
}

const string = (value: unknown) => (typeof value === "string" ? value : null);

/** The path an item had before each rename or move it records, newest first. */
function identityChanges(
  rows: readonly IdentityEventRow[],
  trashPaths: ReadonlyMap<string, string>,
) {
  const changes: Change[] = [];
  let fileId: number | null = null;
  let current: string | null = null;
  for (const row of rows) {
    if (row.fileId !== fileId) {
      fileId = row.fileId;
      current = row.path;
      // In trash, its renames and moves happened at its place before; restores return it there.
      const trashId = trashIdOf(current);
      if (trashId !== null) {
        const original = trashPaths.get(trashId);
        current =
          original === undefined
            ? null
            : moved(current, FileVersions.trashLocation(trashId), original);
      }
    }
    if (current === null) continue;
    const parsed = fileActivitySchema.safeParse({
      ...row.details,
      action: row.action,
    });
    if (!parsed.success) {
      // Where it was before is unknown from here on.
      current = null;
      continue;
    }
    const event = parsed.data;
    const key = keyOf(row);
    if (event.action === "renamed" || event.action === "moved") {
      const parent = path.posix.dirname(current);
      const before: string =
        event.action === "renamed"
          ? path.posix.join(parent === "." ? "" : parent, event.from)
          : path.posix.join(event.from, path.posix.basename(current));
      changes.push({ from: before, to: current, lo: key, hi: key });
      current = before;
    } else if (event.action === "uploaded" || event.action === "copied") {
      changes.push({ from: null, to: current, lo: key, hi: key });
      current = null;
    }
  }
  return changes;
}

/** A link's audit events, and how its record ended. */
type ShareTrack = {
  events: AuditRow[];
  end:
    | { kind: "live"; at: string; mode: string }
    | { kind: "revoked" }
    /** Removed with the account that made it. */
    | { kind: "creator-removed" }
    /** Gone without a recorded reason. */
    | { kind: "vanished" };
};

function shareTracks(snapshot: AuditSnapshot) {
  const live = new Map<string, { at: string; mode: string }>();
  for (const share of snapshot.shares)
    live.set(share.id, { at: share.path, mode: share.mode });
  // A link on an item in trash waits with it, at its place there.
  for (const item of snapshot.trash)
    for (const share of item.shares)
      live.set(share.id, {
        at: moved(share.path, item.path, FileVersions.trashLocation(item.id)),
        mode: share.mode,
      });
  const events = new Map<string, AuditRow[]>();
  for (const row of snapshot.audit) {
    if (!row.action.startsWith("share.") || row.targetId === null) continue;
    const list = events.get(row.targetId);
    if (list) list.push(row);
    else events.set(row.targetId, [row]);
  }
  const tracks = new Map<string, ShareTrack>();
  for (const [id, rows] of events) {
    const now = live.get(id);
    const creator = rows.find((row) => row.action === "share.created")?.actorId;
    tracks.set(id, {
      events: rows,
      end: now
        ? { kind: "live", ...now }
        : rows.some((row) => row.action === "share.revoked")
          ? { kind: "revoked" }
          : creator && !snapshot.accounts.has(creator)
            ? { kind: "creator-removed" }
            : { kind: "vanished" },
    });
  }
  return tracks;
}

/** A link's mode at `row`: as recorded by the change before it, or as it is now if it never changed. */
function modeAt(
  row: AuditRow,
  track: ShareTrack | undefined,
): ShareMode | null {
  if (!track) return null;
  const changes = track.events.filter(
    (event) => event.action === "share.updated",
  );
  const before = changes.filter((event) => event.id < row.id).at(-1);
  const recorded = shareModeSchema.safeParse(
    before
      ? before.details?.mode
      : changes.length === 0 && track.end.kind === "live"
        ? track.end.mode
        : null,
  );
  return recorded.success ? recorded.data : null;
}

/** The history event an audit row records, or null for rows that are not one or cannot be read. */
function activityOf(
  row: AuditRow,
  tracks: ReadonlyMap<string, ShareTrack>,
): FileActivity | null {
  const details = row.details ?? {};
  const track = tracks.get(row.targetId ?? "");
  const event = (() => {
    switch (row.action) {
      case "share.created":
        return { action: "link_created", mode: modeAt(row, track) };
      case "share.updated":
        return { action: "link_updated", mode: details.mode };
      case "share.revoked":
        return { action: "link_removed", mode: modeAt(row, track) };
      case "grant.added":
      case "grant.removed":
        return {
          action:
            row.action === "grant.added" ? "access_added" : "access_removed",
          subject: { type: details.subjectType, id: details.subjectId },
          permission: details.permission,
        };
      case "version.restored":
        return { action: "version_restored" };
      case "trash.moved":
        return { action: "trashed" };
      case "trash.restored":
        return { action: "restored" };
      default:
        return null;
    }
  })();
  if (event === null) return null;
  const parsed = fileActivitySchema.safeParse(event);
  return parsed.success ? parsed.data : null;
}

/** Where the item an event was about is now. */
function locate(
  row: AuditRow,
  tracks: ReadonlyMap<string, ShareTrack>,
  versions: ReadonlyMap<string, string>,
  changes: Changes,
  trashIds: ReadonlySet<string>,
): Walk {
  const found = (at: string): Walk => {
    const trashId = trashIdOf(at);
    return trashId !== null && !trashIds.has(trashId)
      ? { kind: "lost", reason: "trash-emptied", stays: [] }
      : { kind: "found", at, stays: [] };
  };
  const label = row.targetId ?? "";
  switch (row.action) {
    case "share.created":
    case "share.updated":
    case "share.revoked": {
      const track = tracks.get(label);
      const last = track?.events.at(-1);
      if (!track || !last?.targetLabel)
        return { kind: "lost", reason: "unreadable", stays: [] };
      switch (track.end.kind) {
        case "live":
          return found(track.end.at);
        // Its last path is where its item was then.
        case "revoked":
        case "creator-removed":
          return changes.walk(last.targetLabel, keyOf(last), trashIds);
        case "vanished":
          return { kind: "lost", reason: "record-vanished", stays: [] };
      }
    }
    case "version.restored": {
      const at = versions.get(string(row.details?.versionId) ?? "");
      return at === undefined
        ? changes.walk(label, keyOf(row), trashIds)
        : found(at);
    }
    case "trash.moved":
      return changes.walk(
        FileVersions.trashLocation(string(row.details?.trashId) ?? ""),
        keyOf(row),
        trashIds,
      );
    default:
      return changes.walk(label, keyOf(row), trashIds);
  }
}

/** Read the audit trail into history; see the module comment. */
function plan(snapshot: AuditSnapshot): AuditPlan {
  const trashIds = new Set(snapshot.trash.map((item) => item.id));
  const changes = new Changes();

  // Trash: exact moves out and back, from the audit trail or, where it no longer has them, the
  // items still in trash.
  const recordedTrash = new Set<string>();
  for (const row of snapshot.audit) {
    const trashId = string(row.details?.trashId);
    if (trashId === null || row.targetId === null) continue;
    const place = FileVersions.trashLocation(trashId);
    const key = keyOf(row);
    if (row.action === "trash.moved") {
      recordedTrash.add(trashId);
      changes.add({ from: row.targetId, to: place, lo: key, hi: key });
    } else if (row.action === "trash.restored")
      changes.add({ from: place, to: row.targetId, lo: key, hi: key });
  }
  for (const item of snapshot.trash) {
    if (recordedTrash.has(item.id)) continue;
    const key: Key = [item.deletedAt, 0];
    changes.add({
      from: item.path,
      to: FileVersions.trashLocation(item.id),
      lo: key,
      hi: key,
    });
  }
  const trashPaths = new Map(
    snapshot.trash.map((item) => [item.id, item.path]),
  );
  for (const change of identityChanges(snapshot.identityEvents, trashPaths))
    changes.add(change);

  // A link's path follows its item, so a path that changes between two of its events is a move
  // between them.
  const tracks = shareTracks(snapshot);
  for (const { events } of tracks.values())
    for (let index = 1; index < events.length; index++) {
      const before = events[index - 1];
      const after = events[index];
      if (
        before?.targetLabel &&
        after?.targetLabel &&
        before.targetLabel !== after.targetLabel
      )
        changes.add({
          from: before.targetLabel,
          to: after.targetLabel,
          lo: keyOf(before),
          hi: keyOf(after),
        });
    }

  // Records that follow their item say where it is now; where the changes known so far do not
  // lead there, it moved at some point since.
  const anchors: Change[] = [];
  const anchor = (label: string, key: Key, at: string) => {
    const walk = changes.walk(label, key, trashIds);
    if (walk.kind !== "found" || walk.at !== at)
      anchors.push({ from: label, to: at, lo: key, hi: now });
  };
  for (const track of tracks.values()) {
    const last = track.events.at(-1);
    if (last?.targetLabel && track.end.kind === "live")
      anchor(last.targetLabel, keyOf(last), track.end.at);
  }
  const versions = new Map(
    snapshot.versions.map((entry) => [entry.id, entry.path]),
  );
  for (const row of snapshot.audit) {
    if (row.action !== "version.restored" || row.targetId === null) continue;
    const at = versions.get(string(row.details?.versionId) ?? "");
    if (at !== undefined) anchor(row.targetId, keyOf(row), at);
  }
  for (const change of anchors) changes.add(change);

  // A record gone without a reason means its item went somewhere unknown, from wherever it was.
  const evidence: Change[] = [];
  const vanished = (walk: Walk) => {
    if (walk.kind === "found")
      for (const stay of walk.stays)
        evidence.push({
          from: stay.at,
          to: null,
          lo: stay.since,
          hi: stay.until,
        });
  };
  for (const track of tracks.values()) {
    const last = track.events.at(-1);
    if (last?.targetLabel && track.end.kind === "vanished")
      vanished(changes.walk(last.targetLabel, keyOf(last), trashIds));
  }
  // A grant stays on its item until it is removed or given again, its item goes to Trash, or
  // its person or group is removed.
  const grantsNow = new Set(
    snapshot.grants.map(
      (grant) => `${grant.subjectType}:${grant.subjectId}:${grant.path}`,
    ),
  );
  for (const item of snapshot.trash)
    for (const grant of item.grants)
      grantsNow.add(
        `${grant.subjectType}:${grant.subjectId}:${moved(grant.path, item.path, FileVersions.trashLocation(item.id))}`,
      );
  const grantEvents = new Map<string, AuditRow[]>();
  for (const row of snapshot.audit) {
    if (!row.action.startsWith("grant.") || row.targetId === null) continue;
    const type = string(row.details?.subjectType);
    const id = string(row.details?.subjectId);
    if (type === null || id === null) continue;
    // Removed with its person or group.
    if (type === "user" ? !snapshot.accounts.has(id) : !snapshot.groups.has(id))
      continue;
    const subject = `${type}:${id}`;
    const list = grantEvents.get(subject);
    if (list) list.push(row);
    else grantEvents.set(subject, [row]);
  }
  for (const [subject, rows] of grantEvents)
    for (const [index, row] of rows.entries()) {
      if (row.action !== "grant.added" || row.targetId === null) continue;
      const walk = changes.walk(row.targetId, keyOf(row), trashIds);
      if (walk.kind === "found" && grantsNow.has(`${subject}:${walk.at}`))
        continue;
      const accounted = rows
        .slice(index + 1)
        .some((other) =>
          walk.stays.some(
            (stay) =>
              stay.at === other.targetId &&
              later(keyOf(other), stay.since) &&
              !later(keyOf(other), stay.until),
          ),
        );
      if (!accounted) vanished(walk);
    }
  for (const change of evidence) changes.add(change);

  // Each event before the cutoff, followed to its item now.
  const events: PlannedEvent[] = [];
  const skipped: Partial<Record<SkipReason, number>> = {};
  const skip = (reason: SkipReason) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  for (const row of snapshot.audit) {
    if (row.at >= snapshot.cutoff) continue;
    const activity = activityOf(row, tracks);
    if (activity === null) {
      skip("unreadable");
      continue;
    }
    if (row.actorType !== "user" || row.actorId === null) {
      skip("not-a-person");
      continue;
    }
    const walk = locate(row, tracks, versions, changes, trashIds);
    if (walk.kind === "lost") {
      skip(walk.reason);
      continue;
    }
    events.push({
      auditId: row.id,
      at: row.at,
      path: walk.at,
      actor: {
        id: row.actorId,
        name: snapshot.accounts.get(row.actorId) ?? row.actorLabel ?? "",
      },
      activity,
    });
  }
  return { events, skipped };
}

export const AuditActivity = { readActions, plan } as const;
