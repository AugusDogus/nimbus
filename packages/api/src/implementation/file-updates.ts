import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as Path from "effect/Path";
import { lookupAccess } from "../access";
import {
  isFileEvent,
  type FileEvent,
  type FileUpdate,
  type QueuedFileEvent,
} from "../contracts/file-events";
import type { DriveFailure, SafePath } from "../contracts/drive";
import { statPath } from "../fs-utils";
import { isFsError } from "../safe-path";
import { Drive, io, resolve } from "./drive";

export const SESSION_RECHECK_MS = 1000;

function within(
  paths: Path.Path,
  root: string,
  requested: SafePath,
  direct: boolean,
  item: QueuedFileEvent,
) {
  if (item.kind === "overflow") return item;
  const { event } = item;
  if (!isFileEvent(event)) return null;
  const absolute = paths.resolve(root, event.path);
  const relative = paths.relative(requested.absolute, absolute);
  if (
    relative === "" ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative) ||
    (direct && relative.includes(paths.sep)) ||
    relative.split(paths.sep).includes(".nimbus")
  )
    return null;
  const path = paths.relative(root, absolute).split(paths.sep).join("/");
  return {
    kind: "event",
    event,
    absolute,
    path,
    name: paths.basename(path),
  } as const;
}

const describe = Effect.fn("FileUpdates.describe")(
  function* (relative: string, absolute: string) {
    yield* resolve(relative);
    const stats = yield* io("inspect file change", () => statPath(absolute));
    if (stats.isDirectory) return "dir" as const;
    return stats.isFile ? ("file" as const) : ("other" as const);
  },
  Effect.catchTags({
    PathError: () => Effect.succeed(null),
    DriveFailure: ({ cause }) =>
      Effect.succeed(isFsError(cause, "ENOENT") ? ("removed" as const) : null),
  }),
);

const sessionCheck = Effect.fn("FileUpdates.sessionCheck")(function* (
  valid: Effect.Effect<boolean, DriveFailure>,
) {
  let checked = yield* Clock.currentTimeMillis;
  return Effect.fn("FileUpdates.stillValid")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - checked < SESSION_RECHECK_MS) return true;
    if (!(yield* valid)) return false;
    checked = yield* Clock.currentTimeMillis;
    return true;
  });
});

type AccessStore = Parameters<typeof lookupAccess>[0];

export function makeFileUpdates() {
  // external: Each subscriber sees the same watcher object. Share its epoch and stat until the last reader releases it.
  const epochs = new WeakMap<FileEvent, Effect.Effect<number, DriveFailure>>();
  const facts = new WeakMap<FileEvent, ReturnType<typeof describe>>();

  const update = Effect.fn("FileUpdates.update")(function* (
    store: AccessStore,
    userId: string,
    item: NonNullable<ReturnType<typeof within>>,
  ) {
    if (item.kind === "overflow")
      return { kind: "resync", ts: yield* Clock.currentTimeMillis } as const;
    const { event, path, absolute } = item;
    let epoch = epochs.get(event);
    if (!epoch) {
      epoch = yield* Effect.cached(
        io("read file access epoch", () => store.accessEpoch()),
      );
      epochs.set(event, epoch);
    }
    const access = yield* lookupAccess(store, userId, epoch);
    if (!access.can(path, "read")) return null;
    let read = facts.get(event);
    if (!read) {
      read = yield* Effect.cached(describe(path, absolute));
      facts.set(event, read);
    }
    const type = yield* read;
    if (type === null) return null;
    return {
      kind: "delta",
      path,
      name: item.name,
      type: type === "removed" ? "other" : type,
      action:
        type === "removed"
          ? "removed"
          : event.event === "change"
            ? "changed"
            : "added",
      ts: event.ts,
    } satisfies FileUpdate;
  });

  return (
    store: AccessStore,
    userId: string,
    requested: string,
    valid: Effect.Effect<boolean, DriveFailure>,
    events: Stream.Stream<QueuedFileEvent>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const drive = yield* Drive;
        const paths = yield* Path.Path;
        const root = drive.root();
        const folder = yield* resolve(requested);
        const stillValid = yield* sessionCheck(valid);
        return events.pipe(
          Stream.map((item) =>
            within(paths, root, folder, requested.length > 0, item),
          ),
          Stream.filter(Predicate.isNotNull),
          Stream.takeWhileEffect(() => stillValid()),
          Stream.mapEffect((item) => update(store, userId, item)),
          Stream.filter(Predicate.isNotNull),
        );
      }),
    );
}
