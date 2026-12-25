import * as Effect from "effect/Effect";
import type {
  DriveStore,
  LinkRemoval,
  PendingChange,
  TrashItem,
  TrashReturn,
} from "../drive-store";
import { DriveFailure } from "../contracts/drive";
import type { Recovery } from "../pending-changes";
import { io } from "./drive";

type Change = { id: string; source: string; destination: string } & (
  | { kind: "move"; from: string; to: string }
  | { kind: "trash"; item: TrashItem }
  | { kind: "restore"; trashId: string; returning: TrashReturn }
);

type Journal = Pick<
  DriveStore,
  | "addPendingChange"
  | "removePendingChange"
  | "addTrash"
  | "restoreTrash"
  | "movePath"
>;

type RelocationFiles = {
  readonly identity: (absolute: string) => Promise<string>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly partway: (cause: unknown) => Error;
  readonly moveError: (cause: unknown, from: string, to: string) => unknown;
  readonly trashError: (cause: unknown, path: string) => unknown;
  readonly restoreError: (cause: unknown) => unknown;
};

function steps(store: Journal, change: Change, files: RelocationFiles) {
  const { source, destination, id } = change;
  return {
    rename: io("rename drive item", () => files.rename(source, destination)),
    reverse: io("reverse failed relocation", () =>
      files.rename(destination, source),
    ),
    settle: io("settle relocation", () => store.removePendingChange(id)),
    partway: (error: DriveFailure) =>
      new DriveFailure({
        operation: error.operation,
        cause: files.partway(error.cause),
      }),
  };
}

type Steps = ReturnType<typeof steps>;

const move = Effect.fn("Changes.move")(function* (
  store: Journal,
  { id, from, to }: Extract<Change, { kind: "move" }>,
  files: RelocationFiles,
  { rename, reverse, settle, partway }: Steps,
) {
  yield* rename.pipe(
    Effect.mapError(
      (error) =>
        new DriveFailure({
          operation: error.operation,
          cause: files.moveError(error.cause, from, to),
        }),
    ),
    Effect.tapError(() => settle),
  );
  // external: movePath settles the journal in the same transaction as the metadata.
  yield* io("relocate sharing and history", () =>
    store.movePath(from, to, id),
  ).pipe(
    Effect.tapError(() =>
      reverse.pipe(Effect.mapError(partway), Effect.andThen(settle)),
    ),
  );
});

const trash = Effect.fn("Changes.trash")(function* (
  store: Journal,
  item: TrashItem,
  files: RelocationFiles,
  { rename, settle, partway }: Steps,
) {
  const removals = yield* io("detach sharing", () => store.addTrash(item));
  yield* rename.pipe(
    Effect.mapError(
      (error) =>
        new DriveFailure({
          operation: error.operation,
          cause: files.trashError(error.cause, item.path),
        }),
    ),
    Effect.tapError(() =>
      io("undo trash record", () => store.restoreTrash(item.id, "undo")).pipe(
        Effect.andThen(settle),
      ),
    ),
  );
  yield* settle.pipe(Effect.mapError(partway));
  return removals;
});

const restore = Effect.fn("Changes.restore")(function* (
  store: Journal,
  { trashId, returning }: Extract<Change, { kind: "restore" }>,
  files: RelocationFiles,
  { rename, reverse, settle }: Steps,
) {
  yield* rename.pipe(
    Effect.mapError(
      (error) =>
        new DriveFailure({
          operation: error.operation,
          cause: files.restoreError(error.cause),
        }),
    ),
    Effect.tapError(() => settle),
  );
  yield* io("restore sharing", () =>
    store.restoreTrash(trashId, returning),
  ).pipe(Effect.tapError(() => reverse.pipe(Effect.andThen(settle))));
  yield* settle;
});

function recordOf(change: Change) {
  if (change.kind === "move")
    return { kind: change.kind, from: change.from, to: change.to };
  if (change.kind === "trash")
    return { kind: change.kind, trashId: change.item.id };
  // external: Recovery undoes an interrupted trash, links included, so undoing one is journaled as one.
  return {
    kind: change.returning === "undo" ? ("trash" as const) : change.kind,
    trashId: change.trashId,
  };
}

export const relocate = Effect.fn("Changes.relocate")(function* (
  store: Journal,
  change: Change,
  files: RelocationFiles,
) {
  const { source, id } = change;
  const identity = yield* io("identify source", () => files.identity(source));
  yield* io("journal relocation", () =>
    store.addPendingChange({ id, identity, ...recordOf(change) }),
  );
  const actions = steps(store, change, files);
  const none: readonly LinkRemoval[] = [];
  if (change.kind === "move") {
    yield* move(store, change, files, actions);
    return none;
  }
  if (change.kind === "trash")
    return yield* trash(store, change.item, files, actions);
  yield* restore(store, change, files, actions);
  return none;
}, Effect.uninterruptible);

type RecoveryFiles = {
  readonly identity: (
    relative: string,
  ) => Effect.Effect<string | null, DriveFailure>;
  readonly trashIdentity: (
    id: string,
  ) => Effect.Effect<string | null, DriveFailure>;
};

export const recover = Effect.fn("Changes.recover")(function* (
  store: Pick<
    DriveStore,
    "getTrash" | "removePendingChange" | "movePath" | "restoreTrash"
  >,
  change: PendingChange,
  files: RecoveryFiles,
): Effect.fn.Return<Recovery["outcome"], DriveFailure> {
  const settle = io("settle recovered change", () =>
    store.removePendingChange(change.id),
  );
  if (change.kind === "move") {
    const [from, to] = yield* Effect.all(
      [files.identity(change.from), files.identity(change.to)],
      { concurrency: 2 },
    );
    if (from !== change.identity && to === change.identity) {
      yield* io("finish interrupted move", () =>
        store.movePath(change.from, change.to, change.id),
      );
      return "finished";
    }
    yield* settle;
    return from === change.identity && to !== change.identity
      ? "undone"
      : "unclear";
  }
  const item = yield* io("read interrupted trash record", () =>
    store.getTrash(change.trashId),
  );
  const payload = yield* files.trashIdentity(change.trashId);
  if (payload !== null && payload !== change.identity) return "unclear";
  const trashed = payload === change.identity;
  const original =
    item !== null && (yield* files.identity(item.path)) === change.identity;
  if (!trashed && original)
    yield* io("reattach interrupted sharing", () =>
      store.restoreTrash(
        change.trashId,
        change.kind === "trash" ? "undo" : "restore",
      ),
    );
  yield* settle;
  if (item && !trashed && !original) return "unclear";
  return (change.kind === "trash") === trashed ? "finished" : "undone";
}, Effect.uninterruptible);
