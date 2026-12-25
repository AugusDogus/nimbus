import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as MutableList from "effect/MutableList";
import { lookupAccess, type Access } from "../access";
import { DriveFailure, DriveRefusal, type SafePath } from "../contracts/drive";
import type {
  CopyDepth,
  CopyOptions,
  ExistingDestination,
  TransferOptions,
} from "../contracts/transfers";
import type { DriveStore } from "../drive-store";
import { ActivityActor, FileActivityQueue } from "../file-activity";
import { publishFileEvent } from "../file-events";
import { forgetFileLocks, withMutation } from "../file-mutations";
import { replaceContent } from "../file-versions";
import { Homes } from "../homes";
import { isWithinPath } from "../safe-path";
import { authorize } from "./access";
import { Drive, check, existing, io, list, locate, resolve } from "./drive";
import {
  TransferFiles,
  basename,
  checkCancelled,
  claim,
  copyBatch,
  mutable,
  parentPath,
  partway,
  unused,
  withStaging,
} from "./transfer-files";
import { restoreUnlocked, trashUnlocked } from "./trash";

type Source = Effect.Success<ReturnType<typeof existing>>;

const separate = (source: string, target: string) => {
  if (isWithinPath(source, target))
    return new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose a different destination outside this folder.",
    });
  if (isWithinPath(target, source))
    return new DriveRefusal({
      code: "BAD_REQUEST",
      message:
        "Choose a destination that does not contain this item. Replacing it would delete the item itself.",
    });
  return Effect.void;
};

function recordMove(access: Access, from: string, to: string) {
  const actor = ActivityActor.of(access.user);
  if (parentPath(from) !== parentPath(to))
    FileActivityQueue.record(to, actor, {
      action: "moved",
      from: parentPath(from),
      to: parentPath(to),
    });
  if (basename(from) !== basename(to))
    FileActivityQueue.record(to, actor, {
      action: "renamed",
      from: basename(from),
    });
}

type Transfer = {
  source: Source;
  target: SafePath;
  existing: ExistingDestination;
  trashId: string;
} & ({ kind: "copy"; staging: string } | { kind: "move" });

const publishVacant = Effect.fn("Transfers.publishVacant")(function* (
  store: DriveStore,
  transfer: Transfer,
) {
  const { source, target } = transfer;
  const files = yield* TransferFiles;
  yield* claim(store, target);
  if (transfer.kind === "copy")
    return yield* files.rename(transfer.staging, target.absolute);
  yield* files.relocate(store, {
    id: yield* files.id,
    kind: "move",
    from: source.relative,
    to: target.relative,
    source: source.absolute,
    destination: target.absolute,
  });
});

const publish = Effect.fn("Transfers.publish")(function* (
  store: DriveStore,
  access: Access,
  transfer: Transfer,
) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  const { source, target, trashId } = transfer;
  const current = yield* files.stat(target.absolute);
  if (!current) {
    yield* publishVacant(store, transfer);
    return "vacant" as const;
  }
  if (
    transfer.kind === "move" &&
    current.dev === source.stats.dev &&
    current.ino === source.stats.ino
  )
    return yield* new DriveRefusal({
      code: "CONFLICT",
      message:
        "These two names are hard links to the same file on the server, so moving one onto the other would change nothing. Nothing was changed. Delete the name you no longer need instead.",
    });
  if (transfer.existing === "refuse") yield* unused(target.absolute);
  if (source.stats.isFile() && current.isFile()) {
    // external: Save-by-replace editors expect destination grants, links and history to survive.
    yield* replaceContent({
      drive: store,
      dataRoot: drive.root(),
      path: target.relative,
      incoming: transfer.kind === "copy" ? transfer.staging : source.absolute,
      archivedBy: access.user.id,
    }).pipe(
      Effect.catchTags({
        DriveFailure: (error) =>
          transfer.kind === "move"
            ? new DriveFailure({
                operation: error.operation,
                cause: files.moveError(
                  error.cause,
                  source.relative,
                  target.relative,
                ),
              })
            : error,
      }),
    );
    if (transfer.kind === "move")
      yield* io("clear merged file's records", () =>
        store.claimVacant(source.relative),
      ).pipe(Effect.mapError(partway));
    return "content" as const;
  }
  yield* trashUnlocked(store, access, target.relative, trashId);
  yield* publishVacant(store, transfer).pipe(
    Effect.tapError(() => restoreUnlocked(store, access, trashId, "undo")),
  );
  return "trashed" as const;
});

const commit = Effect.fn("Transfers.commit")(function* (
  store: DriveStore,
  access: Access,
  transfer: Transfer,
) {
  const files = yield* TransferFiles;
  const { source, target } = transfer;
  const replacement = yield* publish(store, access, transfer);
  if (transfer.kind === "copy")
    yield* io("copy WebDAV dead properties", () =>
      store.copyDavProperties(source.relative, target.relative),
    ).pipe(Effect.mapError(partway));
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish transfer events", () => {
    if (transfer.kind === "move") forgetFileLocks(source.relative);
    if (replacement === "content")
      FileActivityQueue.record(target.relative, ActivityActor.of(access.user), {
        action: "edited",
      });
    else if (transfer.kind === "copy")
      FileActivityQueue.record(target.relative, ActivityActor.of(access.user), {
        action: "copied",
        from: parentPath(source.relative),
      });
    else recordMove(access, source.relative, target.relative);
    if (transfer.kind === "move")
      publishFileEvent({ path: source.absolute, event: "delete", ts });
    publishFileEvent({
      path: target.absolute,
      event: replacement === "content" ? "change" : "rename",
      ts,
    });
  }).pipe(Effect.mapError(partway));
  const identity = yield* files
    .identity(target.absolute)
    .pipe(Effect.mapError(partway));
  return {
    path: target.relative,
    replaced: replacement !== "vacant",
    identity,
  };
});

export const moveUnlocked = Effect.fn("Transfers.moveUnlocked")(function* (
  store: DriveStore,
  access: Access,
  sourcePath: string,
  targetPath: string,
  existingDestination: ExistingDestination,
  trashId: string,
) {
  const source = yield* locate(sourcePath);
  const target = yield* locate(targetPath);
  yield* mutable(source.relative);
  yield* mutable(target.relative);
  yield* Homes.requireNotReservedEffect(store, target.relative);
  yield* authorize(access, source.relative, "write");
  yield* authorize(access, target.relative, "write");
  yield* resolve(target.relative);
  const item = yield* existing(source.relative);
  // external: A moved folder will inherit its destination's sharing for the whole subtree.
  if (item.stats.isDirectory())
    yield* authorize(access, source.relative, "admin");
  yield* separate(source.relative, target.relative);
  yield* Homes.requireNotHomeEffect(store, source.relative);
  const result = yield* commit(store, access, {
    source: item,
    target,
    kind: "move",
    existing: existingDestination,
    trashId,
  });
  return { name: basename(target.relative), ...result };
});

const moveCurrent = Effect.fn("Transfers.moveCurrent")(function* (
  store: DriveStore,
  userId: string,
  source: string,
  target: string,
  options: TransferOptions,
  trashId: string,
) {
  yield* checkCancelled(options.signal);
  const current = yield* lookupAccess(store, userId);
  return yield* moveUnlocked(
    store,
    current,
    source,
    target,
    options.existing ?? "refuse",
    trashId,
  );
});

export const move = Effect.fn("Transfers.move")(function* (
  store: DriveStore,
  access: Access,
  sourcePath: string,
  targetPath: string,
  options: TransferOptions = {},
) {
  const files = yield* TransferFiles;
  const source = yield* locate(sourcePath);
  const target = yield* locate(targetPath);
  yield* authorize(access, source.relative, "write");
  yield* authorize(access, target.relative, "write");
  const trashId = yield* files.id;
  return yield* withMutation(
    [source.relative, target.relative],
    { userId: access.user.id, lockTokens: options.lockTokens },
    moveCurrent(
      store,
      access.user.id,
      source.relative,
      target.relative,
      options,
      trashId,
    ),
    { trash: [trashId] },
  );
});

const stageCopy = Effect.fn("Transfers.stageCopy")(function* (
  access: Access,
  source: Source,
  staging: string,
  depth: CopyDepth,
  signal: AbortSignal | undefined,
) {
  const files = yield* TransferFiles;
  const drive = yield* Drive;
  yield* checkCancelled(signal);
  if (!source.stats.isDirectory())
    return yield* Effect.uninterruptible(files.copy(source.absolute, staging));
  yield* Effect.uninterruptible(files.mkdir(staging));
  if (depth === "0") return;
  const pending = MutableList.make<string>();
  MutableList.append(pending, source.relative);
  for (;;) {
    const directory = MutableList.take(pending);
    if (directory === MutableList.Empty) break;
    yield* checkCancelled(signal);
    const batch: { from: string; to: string }[] = [];
    for (const entry of yield* list(directory, access)) {
      if (!access.can(entry.path, "read")) continue;
      const to = drive.join(
        staging,
        entry.path.slice(source.relative.length + 1),
      );
      if (entry.type === "dir") {
        yield* Effect.uninterruptible(files.mkdir(to));
        MutableList.append(pending, entry.path);
      } else batch.push({ from: drive.join(drive.root(), entry.path), to });
    }
    yield* copyBatch(batch, signal);
  }
  yield* checkCancelled(signal);
});

const publishCopy = Effect.fn("Transfers.publishCopy")(function* (
  store: DriveStore,
  userId: string,
  transfer: Transfer,
  signal: AbortSignal | undefined,
) {
  yield* checkCancelled(signal);
  const current = yield* lookupAccess(store, userId);
  yield* authorize(current, transfer.source.relative, "read");
  yield* authorize(current, transfer.target.relative, "write");
  yield* resolve(transfer.target.relative);
  return yield* commit(store, current, transfer);
});

export const copy = Effect.fn("Transfers.copy")(function* (
  store: DriveStore,
  access: Access,
  sourcePath: string,
  targetPath: string,
  options: CopyOptions = {},
) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  const requested = yield* drive.locate(sourcePath);
  const destination = yield* drive.locate(targetPath);
  yield* mutable(destination.relative);
  yield* authorize(access, requested.relative, "read");
  yield* authorize(access, destination.relative, "write");
  const target = yield* resolve(targetPath);
  const source = yield* existing(requested.relative);
  yield* separate(source.relative, target.relative);
  const existingDestination = options.existing ?? "refuse";
  if (existingDestination === "refuse") yield* unused(target.absolute);
  const trashId = yield* files.id;
  return yield* withStaging(target, (staging) =>
    stageCopy(
      access,
      source,
      staging,
      options.depth ?? "infinity",
      options.signal,
    ).pipe(
      Effect.andThen(
        withMutation(
          [target.relative],
          { userId: access.user.id, lockTokens: options.lockTokens },
          publishCopy(
            store,
            access.user.id,
            {
              kind: "copy",
              source,
              target,
              staging,
              trashId,
              existing: existingDestination,
            },
            options.signal,
          ),
          { trash: [trashId] },
        ),
      ),
    ),
  );
});
