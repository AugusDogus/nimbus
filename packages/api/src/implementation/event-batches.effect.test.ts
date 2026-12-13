import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { BatchWriteFailure } from "../contracts/event-batches";
import { makeEventBatches } from "./event-batches";

it.effect("restores a failed batch ahead of newer events", () =>
  Effect.gen(function* () {
    const batches = makeEventBatches<number>(3, 2);
    batches.append(1);
    batches.append(2);
    batches.append(3);
    expect(batches.append(4)).toBe(false);
    const failure = new BatchWriteFailure({ size: 2, cause: "disk full" });
    batches.install(() => Effect.fail(failure));
    expect(yield* Effect.flip(batches.flush())).toBe(failure);
    expect(batches.take()).toEqual([1, 2, 3]);
  }),
);

it.effect("serializes concurrent flushes while the sink is writing", () =>
  Effect.gen(function* () {
    const batches = makeEventBatches<number>(3, 1);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const writes: number[] = [];
    let writing = false;
    batches.install(
      Effect.fn("test.write")(function* (events) {
        expect(writing).toBe(false);
        writing = true;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        writes.push(...events);
        writing = false;
      }),
    );
    batches.append(1);
    batches.append(2);
    yield* Effect.all(
      [
        batches.flush(),
        batches.flush(),
        Deferred.await(started).pipe(
          Effect.andThen(Deferred.succeed(release, undefined)),
        ),
      ],
      { concurrency: "unbounded" },
    );
    expect(writes).toEqual([1, 2]);
    expect(batches.take()).toEqual([]);
  }),
);
