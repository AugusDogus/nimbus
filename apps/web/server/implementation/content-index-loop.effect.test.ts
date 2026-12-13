import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";
import { IndexingFailure } from "../contracts/content-indexing";
import * as Loop from "./content-index-loop";
import * as VectorIndex from "./content-vector-indexer";

it.effect(
  "extends a pause through a wake-up and interrupts an idle wait on stop",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const control = yield* Loop.make();
      const events: string[] = [];
      const pass = Effect.fn("IndexTest.pass")(function* () {
        events.push("work");
        yield* control.idle(60_000);
      });
      control.pause(1000);
      const fiber = yield* clock.fork(
        Effect.andThen(
          Effect.sync(clock.dispatched),
          control.run(pass(), () => events.push("error")),
        ),
      );
      yield* clock.advance(750);
      control.pause(1000);
      control.nudge();
      yield* clock.advance(999);
      expect(events).toEqual([]);
      yield* clock.advance(1);
      expect(events).toEqual(["work"]);
      control.stop();
      yield* Fiber.join(fiber);
      expect(events).toEqual(["work"]);
    }),
);

it.effect(
  "a failed pass reports the original cause and waits before retrying",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const control = yield* Loop.make();
      const failures: unknown[] = [];
      const failure = new IndexingFailure({ cause: "unavailable" });
      const pass = Effect.gen(function* () {
        if (failures.length === 0) control.nudge();
        return yield* failure;
      });
      const fiber = yield* clock.fork(
        control.run(pass, (cause) => {
          failures.push(cause);
          clock.dispatched();
        }),
      );
      yield* clock.advance(4999);
      expect(failures).toEqual(["unavailable"]);
      yield* clock.advance(1);
      expect(failures).toEqual(["unavailable", "unavailable"]);
      control.stop();
      yield* Fiber.join(fiber);
    }),
);

const stores = {
  vectors: {
    pending: () => [
      { id: 1, path: "one", dev: 1, ino: 1, size: 1, mtimeMs: 1, extractor: 1 },
    ],
    write: () => expect.unreachable("Unexpected vector write"),
    prune: () => 0,
    chunks: () => 0,
  },
  content: { text: () => "one" },
};

it.effect(
  "a nudge during embedding cannot skip backoff, but a fresh nudge wakes it",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const failures: string[] = [];
      const answer = yield* Deferred.make<void>();
      const job = yield* VectorIndex.make({
        ...stores,
        brokenAfter: 1,
        retryMs: 5000,
        embedder: {
          documents: Effect.fn("IndexTest.slowFailure")(function* () {
            clock.dispatched();
            yield* Deferred.await(answer);
            return { type: "failed" as const, message: "offline" };
          }),
        },
        failed: (message) => failures.push(message),
        error: () => expect.unreachable("Unexpected indexing error"),
      });
      const fiber = yield* clock.fork(job.run);
      job.nudge();
      yield* Deferred.succeed(answer, undefined);
      yield* clock.advance(4999);
      expect(failures).toHaveLength(1);
      job.nudge();
      yield* clock.advance(0);
      expect(failures).toHaveLength(2);
      job.stop();
      yield* Fiber.join(fiber);
    }),
);

it.effect(
  "draining cancels embedding before closing its store and discards the late reply",
  () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const events: string[] = [];
      const job = yield* VectorIndex.make({
        ...stores,
        embedder: {
          documents: Effect.fn("IndexTest.documents")(function* () {
            yield* Deferred.succeed(pending, undefined);
            yield* Deferred.await(answer);
            events.push("answered");
            return { type: "failed" as const, message: "stopped" };
          }),
        },
        error: () => events.push("error"),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => events.push("closed")),
          );
          yield* Loop.launch(job, () => {
            events.push("cancel");
            Deferred.doneUnsafe(answer, Effect.void);
          });
          yield* Deferred.await(pending);
        }),
      );
      expect(events).toEqual(["cancel", "answered", "closed"]);
    }),
);
