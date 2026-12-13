import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { BatchWriteFailure } from "../contracts/event-batches";

type Writer<A> = (events: A[]) => Effect.Effect<void, BatchWriteFailure>;

export const makeEventBatches = <A>(limit: number, batchSize: number) => {
  const lock = Semaphore.makeUnsafe(1);
  let pending: A[] = [];
  let writer: Writer<A> | null = null;

  const prepend = (events: readonly A[]) => {
    pending = events.concat(pending);
  };

  const writeBatch = Effect.fn("EventBatches.writeBatch")(function* (
    write: Writer<A>,
  ) {
    const batch = pending.splice(0, batchSize);
    yield* write(batch).pipe(
      Effect.onError(() => Effect.sync(() => prepend(batch))),
    );
  }, Effect.uninterruptible);

  const flush = Effect.fn("EventBatches.flush")(function* () {
    while (writer && pending.length > 0) yield* writeBatch(writer);
  }, lock.withPermits(1));

  return {
    flush,
    append: (event: A) => {
      if (pending.length >= limit) return false;
      pending.push(event);
      return true;
    },
    ready: () => writer !== null && pending.length > 0,
    take: () => {
      const events = pending;
      pending = [];
      return events;
    },
    prepend,
    install: (sink: Writer<A> | null) => {
      writer = sink;
    },
  };
};
