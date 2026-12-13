import * as Effect from "effect/Effect";
import { BatchWriteFailure } from "./contracts/event-batches";
import { makeEventBatches } from "./implementation/event-batches";

export function createEventQueue<A>(
  name: string,
  limit: number,
  batchSize: number,
) {
  const batches = makeEventBatches<A>(limit, batchSize);
  let timer: ReturnType<typeof setTimeout> | undefined;

  // The queue must not keep Bun running after the server closes.
  function schedule(delay = 250) {
    if (timer || !batches.ready()) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, delay);
    timer.unref?.();
  }

  const flushEffect = batches.flush().pipe(
    Effect.catchTags({
      BatchWriteFailure: ({ size, cause }) =>
        Effect.gen(function* () {
          yield* Effect.logError(
            `Nimbus could not write ${size} ${name} events. They stay queued and will be retried in 5 seconds.`,
            cause,
          );
          clearTimeout(timer);
          timer = undefined;
          schedule(5_000);
        }),
    }),
  );
  const flush = () => Effect.runPromise(flushEffect);
  return {
    flush,
    flushEffect,
    append(event: A) {
      if (!batches.append(event)) return false;
      schedule();
      return true;
    },
    take: batches.take,
    giveBack(events: readonly A[]) {
      if (events.length === 0) return;
      batches.prepend(events);
      schedule();
    },
    install(sink: ((events: A[]) => Promise<void>) | null) {
      batches.install(
        sink &&
          ((batch) =>
            Effect.tryPromise({
              try: () => sink(batch),
              catch: (cause) =>
                new BatchWriteFailure({ size: batch.length, cause }),
            })),
      );
      schedule();
    },
    reset() {
      clearTimeout(timer);
      timer = undefined;
      batches.take();
      batches.install(null);
    },
  };
}
