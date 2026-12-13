import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type { SearchFailure } from "../contracts/search";
import type { FileWatchHandle } from "../watch.worker";

export const layer = (host: {
  readonly startSearch: (
    unreadable: FileWatchHandle["unreadable"],
  ) => Effect.Effect<void, SearchFailure>;
  readonly stopSearch: () => void;
  readonly startContent: Effect.Effect<void, never, Scope.Scope>;
  readonly watch: () => FileWatchHandle;
  readonly subscribe: (handle: FileWatchHandle) => () => void;
}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      let current: FileWatchHandle | undefined;
      yield* host.startContent;
      yield* Effect.acquireRelease(
        host.startSearch((folders) => current?.unreadable(folders)),
        () => Effect.sync(host.stopSearch),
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
