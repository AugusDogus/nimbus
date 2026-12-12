import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { FileWatchHandle } from "../watch.worker";

export const layer = (host: {
  readonly startSearch: (unreadable: FileWatchHandle["unreadable"]) => void;
  readonly stopSearch: () => void;
  readonly startContent: () => void;
  readonly stopContent: () => Promise<void>;
  readonly watch: () => FileWatchHandle;
  readonly subscribe: (handle: FileWatchHandle) => () => void;
}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      let current: FileWatchHandle | undefined;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          host.startSearch((folders) => current?.unreadable(folders)),
        ),
        () => Effect.sync(host.stopSearch),
      );
      yield* Effect.acquireRelease(Effect.sync(host.startContent), () =>
        Effect.promise(host.stopContent),
      );
      const handle = yield* Effect.acquireRelease(
        Effect.sync(host.watch),
        (watcher) =>
          Effect.sync(() => {
            current = undefined;
            watcher.close();
          }),
      );
      current = handle;
      yield* Effect.acquireRelease(
        Effect.sync(() => host.subscribe(handle)),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
    }),
  );
