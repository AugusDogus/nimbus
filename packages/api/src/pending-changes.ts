import type { DriveFailure } from "./contracts/drive";
import * as Effect from "effect/Effect";
import * as Changes from "./implementation/changes";
import { check, io } from "./implementation/drive";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { DriveStore, PendingChange } from "./drive-store";
import { isFsError } from "./safe-path";
import { FileMutations, withScopes } from "./file-mutations";
import { covers, type HeldScope } from "./path-locks";

/**
 * Changes that touch both the filesystem and the database cannot commit both at once. Moving
 * an item to trash records it and then renames it; restoring renames it back and then
 * reattaches its sharing; a move renames and then relocates sharing and history. A crash
 * between the two steps would leave a trash record for a live file, or content whose sharing
 * stayed at its old path. So each of these records a pending change before its filesystem
 * step and removes it with its last step, and `recover`, run at startup before any request,
 * finishes or undoes every change left behind, judging from what is on disk.
 *
 * Version saves need no record: the version's record is written before the rename that
 * replaces the file, so a crash leaves at worst a version identical to the current content.
 */

const trashMarker = (trashId: string) => `trash:${trashId}`;
const restoreMarker = (trashId: string) => `restore:${trashId}`;

const trashedAt = (dataRoot: string, trashId: string) =>
  path.join(dataRoot, ".nimbus", "trash", trashId);

/** What recovery reads about a path; injectable so tests can reproduce filesystem behaviour. */
type StatAt = (
  absolute: string,
) => Promise<Pick<BigIntStats, "dev" | "ino" | "birthtimeNs" | "mtimeNs">>;
const statAt: StatAt = (absolute) => lstat(absolute, { bigint: true });

/**
 * Which item a pending change moves, recorded before its first step: device, inode and birth
 * time. A rename keeps all three, so after a crash the item is recognised wherever it ended
 * up. The inode alone is not enough: ext4 and xfs give a freed inode number to the next file
 * created, so content another program put in the item's place could carry it. Birth time
 * (statx btime, on ext4, xfs, btrfs and tmpfs) never changes for an item, and content created
 * later gets a later one. Where the filesystem reports none, as some FUSE filesystems do, the
 * modification time stands in: a rename keeps it, and only a program setting it on purpose
 * could match it. A changed reading means other content, so recovery reports the change as
 * unclear and leaves its records, as it also does where inode numbers change across restarts
 * (Unraid user shares).
 *
 * Limits, all failing closed except the first two: content could still pass for the item if
 * the clock stepped back far enough for it to be born in the same timestamp tick as the item,
 * or, without birth times, if a program gave it the item's modification time on purpose. The
 * item itself reads differently, so its change is reported unclear, where renaming copies it
 * up (a lower overlayfs layer) or where statx is refused and Bun reports the change time as
 * the birth time. Records written before birth times were recorded (`dev:ino`, unreleased
 * builds only) match nothing and are reported unclear too.
 */
const identityOf = (
  stats: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs" | "mtimeNs">,
) =>
  stats.birthtimeNs > BigInt(0)
    ? `${stats.dev}:${stats.ino}:born:${stats.birthtimeNs}`
    : `${stats.dev}:${stats.ino}:modified:${stats.mtimeNs}`;

/** The identity of the item now at `absolute`. */
const identityAt = async (absolute: string, stat: StatAt = statAt) =>
  identityOf(await stat(absolute));

export type Recovery = {
  change: PendingChange;
  /**
   * `finished`: the filesystem step had happened and the database step was completed now.
   * `undone`: the filesystem step had not happened and the database step was reverted or
   * never needed. `unclear`: the item was found at neither place, or at both, or other
   * content stands where it was, for example because another program changed it meanwhile;
   * the records were left as they are.
   */
  outcome: "finished" | "undone" | "unclear";
};

function recoverOne(
  store: DriveStore,
  dataRoot: string,
  change: PendingChange,
  stat: StatAt,
) {
  const read = (absolute: string) =>
    io("identify file for recovery", () => identityAt(absolute, stat)).pipe(
      Effect.catchIf(
        ({ cause }) =>
          isFsError(cause, "ENOENT") || isFsError(cause, "ENOTDIR"),
        () => Effect.succeed(null),
      ),
    );
  return Changes.recover(store, change, {
    identity: (relative) => read(path.join(dataRoot, relative)),
    trashIdentity: (id) => read(trashedAt(dataRoot, id)),
  });
}

/**
 * Finish or undo every recorded change. Only for a server that starts with no other server
 * running on the installation (see InstallationLock), so every change belongs to a process that
 * has died. Run before serving any request.
 */
const pending = (store: DriveStore) =>
  io("read recovery journal", () => store.listPendingChanges());

const recoverEffect = Effect.fn("Recovery.recover")(function* (
  store: DriveStore,
  dataRoot: string,
  stat: StatAt = statAt,
) {
  const recovered: Recovery[] = [];
  for (const change of yield* pending(store))
    recovered.push({
      change,
      outcome: yield* recoverOne(store, dataRoot, change, stat),
    });
  return recovered;
});

const trashRecord = (store: DriveStore, id: string) =>
  io("read trash recovery record", () => store.getTrash(id));

const scopesOf = Effect.fn("Recovery.scopesOf")(function* (
  store: DriveStore,
  change: PendingChange,
): Effect.fn.Return<[HeldScope, ...HeldScope[]], DriveFailure> {
  if (change.kind === "move")
    return [
      FileMutations.driveScope(change.from),
      FileMutations.driveScope(change.to),
    ];
  const item = yield* trashRecord(store, change.trashId);
  return [
    FileMutations.trashScope(change.trashId),
    ...(item ? [FileMutations.driveScope(item.path)] : []),
  ];
});

/** One grant of what a dead server process held, as the supervisor fences it. */
export type FenceGrant = { grant: number; scopes: HeldScope[] };

/** A change recovery could not settle this time, at the path an operator should look at. */
export type RecoveryFailure = {
  change: PendingChange;
  path: string;
  error: unknown;
};

/** The path a change is about, for an operator to check. */
const pathOfEffect = Effect.fn("Recovery.pathOf")(function* (
  store: DriveStore,
  change: PendingChange,
) {
  if (change.kind === "move") return change.from;
  return (
    (yield* trashRecord(store, change.trashId))?.path ??
    `.nimbus/trash/${change.trashId}`
  );
});

/**
 * Finish or undo the changes server process `owner` left when it died, while other servers keep
 * running, and only those: another process's changes in progress look the same as a crash's
 * leftovers. `fence` is what the dead process held when it died, grant by grant, which the
 * supervisor keeps held for it: changes within one grant are settled first, as nobody else can
 * reach them, and `release` is called for each grant once every change in it is settled, so an
 * unrelated folder is never held up by a path that keeps failing. The rest are settled once
 * their own scopes are held. Each change is read again once nobody else can touch it, and
 * skipped if it was settled meanwhile. A change that fails is reported, not thrown, and its
 * grant stays fenced; the caller tries again.
 */
const recoverOwnedEffect = Effect.fn("Recovery.recoverOwned")(function* (
  store: DriveStore,
  dataRoot: string,
  owner: string,
  fence: readonly FenceGrant[],
  release: (grant: number) => void,
  stat: StatAt = statAt,
) {
  const recovered: Recovery[] = [];
  const failed: RecoveryFailure[] = [];
  /** Settle change `id` if it is still this owner's; false when it failed. */
  const settle = Effect.fn("Recovery.settle")(function* (id: string) {
    const change = yield* io("reread pending change", () =>
      store.getPendingChange(id),
    );
    if (change?.owner !== owner) return true;
    return yield* recoverOne(store, dataRoot, change, stat).pipe(
      Effect.matchEffect({
        onSuccess: (outcome) =>
          Effect.sync(() => {
            recovered.push({ change, outcome });
            return true;
          }),
        onFailure: (error) =>
          Effect.map(pathOfEffect(store, change), (path) => {
            failed.push({ change, path, error: error.cause });
            return false;
          }),
      }),
    );
  });
  const byGrant = new Map<number, PendingChange[]>(
    fence.map((held) => [held.grant, []]),
  );
  const outside: PendingChange[] = [];
  for (const change of yield* pending(store)) {
    if (change.owner !== owner) continue;
    const needed = yield* scopesOf(store, change);
    const holder = fence.find((held) =>
      needed.every((scope) => held.scopes.some((one) => covers(one, scope))),
    );
    if (holder) byGrant.get(holder.grant)?.push(change);
    else outside.push(change);
  }
  for (const [grant, changes] of byGrant) {
    let settled = true;
    for (const change of changes)
      settled = (yield* settle(change.id)) && settled;
    // Only once everything inside it is settled: a failure keeps this grant up.
    if (settled) yield* check("release recovered grant", () => release(grant));
  }
  for (const change of outside)
    yield* withScopes(yield* scopesOf(store, change), settle(change.id));
  return { recovered, failed };
});

const blocksRestoreEffect = (store: DriveStore, trashId: string) =>
  Effect.map(pending(store), (changes) =>
    changes.some(
      (change) => change.kind !== "move" && change.trashId === trashId,
    ),
  );

const forgetTrashItemEffect = (
  store: Pick<DriveStore, "removePendingChange">,
  trashId: string,
) =>
  Effect.forEach(
    [trashMarker(trashId), restoreMarker(trashId)],
    (id) =>
      io("remove trash journal entry", () => store.removePendingChange(id)),
    { concurrency: 2, discard: true },
  );

const adapter =
  <T extends unknown[], A>(
    operation: (...args: T) => Effect.Effect<A, DriveFailure>,
  ) =>
  (...args: T) =>
    operation(...args).pipe(
      Effect.mapError((error) => error.cause),
      Effect.runPromise,
    );

/** One line per recovered change, for the server log. */
function describe({ change, outcome }: Recovery) {
  const what =
    change.kind === "move"
      ? `moving ${change.from} to ${change.to}`
      : `${change.kind === "trash" ? "moving to trash" : "restoring"} trash item ${change.trashId}`;
  switch (outcome) {
    case "finished":
      return `Nimbus finished ${what}, which was interrupted, probably by a crash. Its links, grants and history now follow the item.`;
    case "undone":
      return `Nimbus undid ${what}, which was interrupted before the item moved. The item and its sharing are as they were.`;
    case "unclear":
      return `Nimbus could not tell how far ${what} got before it was interrupted: the item is at neither place, at both, or other content stands where it was. Its records were left unchanged; check the item and its sharing. A trash item in this state cannot be restored, only deleted for good.`;
  }
}

export const PendingChanges = {
  identityAt,
  blocksRestoreEffect,
  blocksRestore: adapter(blocksRestoreEffect),
  forgetTrashItemEffect,
  forgetTrashItem: adapter(forgetTrashItemEffect),
  trashMarker,
  restoreMarker,
  recoverEffect,
  recover: adapter(recoverEffect),
  recoverOwnedEffect,
  recoverOwned: adapter(recoverOwnedEffect),
  pathOfEffect,
  pathOf: adapter(pathOfEffect),
  describe,
} as const;
