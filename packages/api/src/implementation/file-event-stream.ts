import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { FileEvent, QueuedFileEvent } from "../contracts/file-events";

export type FileEventListener = (event: FileEvent) => void;

export const fromWatcher = (
  subscribe: (listener: FileEventListener) => () => void,
  signal: AbortSignal,
  maxQueued: number,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.dropping<FileEvent, Cause.Done>(
        Math.max(1, maxQueued),
      );
      let overflowed = false;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const unsubscribe = subscribe((event) => {
            if (!overflowed)
              overflowed = !Queue.offerUnsafe(queue, event) || maxQueued <= 0;
          });
          const close = () => {
            unsubscribe();
            Queue.endUnsafe(queue);
            Queue.shutdownUnsafe(queue);
          };
          if (signal.aborted) close();
          else signal.addEventListener("abort", close, { once: true });
          return close;
        }),
        (close) =>
          Effect.sync(() => {
            signal.removeEventListener("abort", close);
            if (!signal.aborted) close();
          }),
      );
      // external: A burst from the watcher may overrun the client in one synchronous turn.
      return Queue.take(queue).pipe(
        Effect.flatMap((event): Effect.Effect<QueuedFileEvent> => {
          if (!overflowed) return Effect.succeed({ kind: "event", event });
          overflowed = false;
          return Queue.clear(queue).pipe(
            Effect.as({ kind: "overflow" } as const),
          );
        }),
        Stream.fromEffectRepeat,
      );
    }),
  );
