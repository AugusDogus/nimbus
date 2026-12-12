import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

/** One in-flight dispatch at a time. Start the deadline only after the port has seen the message. */
export function requestClock() {
  let ready = Deferred.makeUnsafe<void>();
  return {
    dispatched: () => Deferred.doneUnsafe(ready, Effect.void),
    fork: Effect.fn("RequestClock.fork")(function* <A, E, R>(
      request: Effect.Effect<A, E, R>,
    ) {
      ready = Deferred.makeUnsafe<void>();
      const fiber = yield* Effect.forkChild(request, {
        startImmediately: true,
      });
      yield* Deferred.await(ready);
      return fiber;
    }),
    advance: (ms: number) =>
      Effect.andThen(Deferred.await(ready), TestClock.adjust(ms)),
  };
}
