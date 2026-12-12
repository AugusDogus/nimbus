import * as Effect from "effect/Effect";
import type { DriveStore, PendingChange, TrashItem } from "../drive-store";
import { DriveFailure } from "../contracts/drive";
import type { Recovery } from "../pending-changes";
import { io } from "./drive";

type Change = { id: string; source: string; destination: string } & (
  | { kind: "move"; from: string; to: string }
  | { kind: "trash"; item: TrashItem }
  | { kind: "restore"; trashId: string }
);

type Journal = Pick<
  DriveStore,
  | "addPendingChange"
  | "removePendingChange"
  | "addTrash"
  | "restoreTrash"
  | "movePath"
>;

export const relocate = Effect.fn("Changes.relocate")(function* (
  store: Journal,
  change: Change,
  files: {
    readonly identity: (absolute: string) => Promise<string>;
    readonly rename: (from: string, to: string) => Promise<void>;
    readonly partway: (cause: unknown) => Error;
    readonly moveError: (cause: unknown, from: string, to: string) => unknown;
  },
) {
  const { source, destination, id } = change;
  const identity = yield* io("identify source", () => files.identity(source));
  const record =
    change.kind === "move"
      ? { kind: change.kind, from: change.from, to: change.to }
      : {
          kind: change.kind,
          trashId: change.kind === "trash" ? change.item.id : change.trashId,
        };
  yield* io("journal relocation", () =>
    store.addPendingChange({ id, identity, ...record }),
  );
  const settle = io("settle relocation", () => store.removePendingChange(id));
  if (change.kind === "trash")
    yield* io("detach sharing", () => store.addTrash(change.item));
  yield* io("rename drive item", () => files.rename(source, destination)).pipe(
    Effect.mapError((error) =>
      change.kind === "move"
        ? new DriveFailure({
            operation: error.operation,
            cause: files.moveError(error.cause, change.from, change.to),
          })
        : error,
    ),
    Effect.tapError(() =>
      change.kind === "trash"
        ? io("undo trash record", () =>
            store.restoreTrash(change.item.id),
          ).pipe(Effect.andThen(settle))
        : settle,
    ),
  );
  if (change.kind === "trash")
    return yield* settle.pipe(
      Effect.mapError(
        (error) =>
          new DriveFailure({
            operation: error.operation,
            cause: files.partway(error.cause),
          }),
      ),
    );
  const update =
    change.kind === "move"
      ? io("relocate sharing and history", () =>
          store.movePath(change.from, change.to, id),
        )
      : io("restore sharing", () => store.restoreTrash(change.trashId));
  yield* update.pipe(
    Effect.tapError(() =>
      io("reverse failed relocation", () =>
        files.rename(destination, source),
      ).pipe(
        Effect.mapError((error) =>
          change.kind === "move"
            ? new DriveFailure({
                operation: error.operation,
                cause: files.partway(error.cause),
              })
            : error,
        ),
        Effect.andThen(settle),
      ),
    ),
  );
  if (change.kind === "restore") yield* settle;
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
      store.restoreTrash(change.trashId),
    );
  yield* settle;
  if (item && !trashed && !original) return "unclear";
  return (change.kind === "trash") === trashed ? "finished" : "undone";
}, Effect.uninterruptible);
