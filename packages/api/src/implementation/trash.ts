import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { accessFor, lookupAccess, type Access } from "../access";
import { auditUser, recordAudit } from "../audit";
import { DriveRefusal } from "../contracts/drive";
import { EmptyTrashFailure } from "../contracts/transfers";
import type {
  DriveStore,
  DriveUser,
  LinkRemoval,
  TrashItem,
  TrashReturn,
} from "../drive-store";
import { ActivityActor, FileActivityQueue } from "../file-activity";
import { publishFileEvent } from "../file-events";
import {
  forgetFileLocks,
  withMutation,
  type MutationCredentials,
} from "../file-mutations";
import { FileVersions } from "../file-versions";
import { Homes } from "../homes";
import { LinkTargets } from "../link-targets";
import { PendingChanges } from "../pending-changes";
import { authorize } from "./access";
import { Drive, check, existing, io, locate, resolve } from "./drive";
import {
  TransferFiles,
  claim,
  mutable,
  parentPath,
  partway,
  unused,
} from "./transfer-files";

const lifetime = 30 * 24 * 60 * 60 * 1000;

function recordLinkRemovals(
  user: DriveUser,
  trashed: string,
  trashId: string,
  removals: readonly LinkRemoval[],
) {
  const actor = ActivityActor.of(user);
  for (const { kind, share, removed } of removals) {
    for (const path of removed)
      FileActivityQueue.record(
        FileVersions.trashLocation(trashId) + path.slice(trashed.length),
        actor,
        kind === "deleted"
          ? {
              action: "link_removed",
              mode: share.mode,
              ...LinkTargets.others(share.targets),
            }
          : { action: "link_item_removed", mode: share.mode },
      );
    const target = {
      type: "share" as const,
      id: share.id,
      label: LinkTargets.label(share.targets),
    };
    recordAudit(
      kind === "deleted"
        ? {
            action: "share.revoked",
            actor: { type: "system" },
            target,
            details: { reason: "trashed", trashedBy: user.id },
          }
        : {
            action: "share.items_removed",
            actor: { type: "system" },
            target,
            details: {
              items: removed.length,
              deleted: false,
              reason: "trashed",
              trashedBy: user.id,
            },
          },
    );
  }
}

export const trashUnlocked = Effect.fn("Trash.trashUnlocked")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
  id: string,
) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  const target = yield* locate(requested);
  yield* mutable(target.relative);
  yield* authorize(access, target.relative, "write");
  const source = yield* existing(target.relative);
  yield* Homes.requireNotHomeEffect(store, target.relative);
  const trashDir = drive.join(drive.root(), ".nimbus/trash");
  yield* files.mkdir(trashDir, true);
  const deletedAt = yield* Clock.currentTimeMillis;
  const removals = yield* files.relocate(store, {
    id: PendingChanges.trashMarker(id),
    kind: "trash",
    item: {
      id,
      path: target.relative,
      deletedBy: access.user.id,
      deletedAt,
      expiresAt: deletedAt + lifetime,
    },
    source: source.absolute,
    destination: drive.join(trashDir, id),
  });
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish move to trash", () => {
    forgetFileLocks(target.relative);
    publishFileEvent({ path: target.absolute, event: "delete", ts });
    FileActivityQueue.record(
      FileVersions.trashLocation(id),
      ActivityActor.of(access.user),
      { action: "trashed" },
    );
    recordLinkRemovals(access.user, target.relative, id, removals);
    recordAudit({
      action: "trash.moved",
      actor: auditUser(access.user),
      target: { type: "path", id: target.relative },
      details: { trashId: id },
    });
  }).pipe(Effect.mapError(partway));
  return { path: target.relative, trashId: id };
});

export const owned = Effect.fn("Trash.owned")(function* (
  store: Pick<DriveStore, "getTrash">,
  access: Access,
  id: string,
) {
  const item = yield* io("look up trash item", () => store.getTrash(id));
  if (!item || (!access.isAdmin && item.deletedBy !== access.user.id))
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message: "This item is no longer in your trash.",
    });
  return item;
});

export const restoreUnlocked = Effect.fn("Trash.restoreUnlocked")(function* (
  store: DriveStore,
  access: Access,
  id: string,
  returning: TrashReturn = "restore",
) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  const item = yield* owned(store, access, id);
  if (yield* PendingChanges.blocksRestoreEffect(store, id))
    return yield* new DriveRefusal({
      code: "CONFLICT",
      message:
        "Nimbus was interrupted while changing this item, and other content now stands in its place in trash, so restoring it could give that content this item's sharing. It was not restored. Delete it for good, or ask a server administrator to check the server's trash folder.",
    });
  const target = yield* resolve(item.path);
  yield* Homes.requireNotReservedEffect(store, target.relative);
  // external: The item's own grants were detached on deletion and return on restore.
  const detached = yield* io("read detached grants", () =>
    store.detachedGrantsFor(id, access.user.id),
  );
  yield* authorize(
    accessFor(access.user, [...access.grants, ...detached]),
    target.relative,
    "write",
  );
  const folder = parentPath(target.relative);
  const parent = yield* drive.stat(drive.join(drive.root(), folder));
  if (!parent?.isDirectory())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: `The folder this item was in, “${folder}”, no longer exists. The item is still in trash. Restore or recreate that folder, then restore this item.`,
    });
  yield* unused(target.absolute);
  yield* claim(store, target);
  yield* files.relocate(store, {
    id:
      returning === "undo"
        ? PendingChanges.trashMarker(id)
        : PendingChanges.restoreMarker(id),
    kind: "restore",
    trashId: id,
    returning,
    source: drive.join(drive.root(), FileVersions.trashLocation(item.id)),
    destination: target.absolute,
  });
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish trash restoration", () => {
    publishFileEvent({ path: target.absolute, event: "rename", ts });
    FileActivityQueue.record(target.relative, ActivityActor.of(access.user), {
      action: "restored",
    });
    recordAudit({
      action: "trash.restored",
      actor: auditUser(access.user),
      target: { type: "path", id: target.relative },
      details: { trashId: item.id },
    });
  });
  return { path: target.relative };
});

const purgeUnlocked = Effect.fn("Trash.purgeUnlocked")(function* (
  store: DriveStore,
  access: Access,
  item: TrashItem,
  mode: "single" | "empty",
) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  const location = FileVersions.trashLocation(item.id);
  yield* FileVersions.discardEffect(store.versions, drive.root(), location);
  yield* files.remove(drive.join(drive.root(), location));
  yield* io("remove trash record", () => store.removeTrash(item.id));
  yield* PendingChanges.forgetTrashItemEffect(store, item.id);
  yield* check("audit trash purge", () =>
    recordAudit({
      action: "trash.purged",
      actor: auditUser(access.user),
      target: { type: "path", id: item.path },
      details:
        mode === "empty"
          ? { trashId: item.id, emptied: true }
          : { trashId: item.id },
    }),
  );
});

export const trash = Effect.fn("Trash.trash")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
  lockTokens?: MutationCredentials["lockTokens"],
) {
  const files = yield* TransferFiles;
  const target = yield* locate(requested);
  yield* authorize(access, target.relative, "write");
  const id = yield* files.id;
  return yield* withMutation(
    [target.relative],
    { userId: access.user.id, lockTokens },
    lookupAccess(store, access.user.id).pipe(
      Effect.flatMap((current) =>
        trashUnlocked(store, current, target.relative, id),
      ),
    ),
    { trash: [id] },
  );
});

export const restore = Effect.fn("Trash.restore")(function* (
  store: DriveStore,
  access: Access,
  id: string,
) {
  const item = yield* owned(store, access, id);
  return yield* withMutation(
    [item.path],
    { userId: access.user.id },
    lookupAccess(store, access.user.id).pipe(
      Effect.flatMap((current) => restoreUnlocked(store, current, id)),
    ),
    { trash: [id] },
  );
});

export const purge = (store: DriveStore, access: Access, id: string) =>
  withMutation(
    [],
    { userId: access.user.id },
    lookupAccess(store, access.user.id).pipe(
      Effect.flatMap((current) =>
        owned(store, current, id).pipe(
          Effect.flatMap((item) =>
            purgeUnlocked(store, current, item, "single"),
          ),
        ),
      ),
    ),
    { trash: [id] },
  );

const emptyConfirmed = Effect.fn("Trash.emptyConfirmed")(function* (
  store: DriveStore,
  userId: string,
  ids: readonly string[],
) {
  const current = yield* lookupAccess(store, userId);
  const confirmed = new Set(ids);
  const visible = yield* io("list confirmed trash", () =>
    store.listTrash(current.isAdmin ? null : current.user.id),
  );
  const items = visible.filter((item) => confirmed.has(item.id));
  let deleted = 0;
  const failures: { path: string; cause: unknown }[] = [];
  // external: Already started database commits must finish before the grant on these items is released.
  yield* Effect.forEach(
    items,
    (item) =>
      Effect.suspend(() =>
        failures.length
          ? Effect.void
          : purgeUnlocked(store, current, item, "empty").pipe(
              Effect.match({
                onSuccess: () => {
                  deleted++;
                },
                onFailure: (error) => {
                  failures.push({ path: item.path, cause: error.cause });
                },
              }),
            ),
      ),
    { concurrency: 16, discard: true },
  );
  const [failure] = failures;
  if (failure)
    return yield* new EmptyTrashFailure({
      deleted,
      total: items.length,
      ...failure,
    });
  yield* check("audit empty trash", () =>
    recordAudit({
      action: "trash.emptied",
      actor: auditUser(current.user),
      details: { deleted, everyone: current.isAdmin },
    }),
  );
  return { deleted };
});

export const empty = (
  store: DriveStore,
  access: Access,
  ids: readonly string[],
) =>
  ids.length === 0
    ? emptyConfirmed(store, access.user.id, ids)
    : withMutation(
        [],
        { userId: access.user.id },
        emptyConfirmed(store, access.user.id, ids),
        { trash: ids },
      );

export type ListedTrashItem = TrashItem & { type: "dir" | "file" };

export const list = Effect.fn("Trash.list")(function* (
  store: Pick<DriveStore, "listTrash">,
  userId: string | null,
) {
  const files = yield* TransferFiles;
  const drive = yield* Drive;
  const items = yield* io("list trash", () => store.listTrash(userId));
  const directory = drive.join(drive.root(), ".nimbus/trash");
  return yield* Effect.forEach(
    items,
    (item) =>
      files.stat(drive.join(directory, item.id)).pipe(
        Effect.map((stats): ListedTrashItem => ({
          ...item,
          type: stats?.isDirectory() ? "dir" : "file",
        })),
      ),
    { concurrency: 32 },
  );
});
