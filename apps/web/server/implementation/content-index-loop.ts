import * as Result from "effect/Result";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import { IndexingFailure } from "../contracts/content-indexing";

export const operation = <A>(run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new IndexingFailure({ cause }) });

export const make = Effect.fn("ContentIndexLoop.make")(function* () {
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const wake = Latch.makeUnsafe();
  let pausedUntil = 0;
  let stopped = false;

  const idle = Effect.fn("ContentIndexLoop.idle")(function* (ms: number) {
    if (stopped || ms <= 0) return;
    yield* wake.await.pipe(
      Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.void }),
    );
    wake.closeUnsafe();
  });

  const backoff = Effect.fn("ContentIndexLoop.backoff")(function* (ms: number) {
    wake.closeUnsafe();
    yield* idle(ms);
  });

  const ready = Effect.fn("ContentIndexLoop.ready")(function* () {
    while (!stopped && now() < pausedUntil) yield* idle(pausedUntil - now());
    return !stopped;
  });

  const run = Effect.fn("ContentIndexLoop.run")(function* (
    pass: Effect.Effect<void, IndexingFailure>,
    failed: (cause: unknown) => void,
  ) {
    while (yield* ready()) {
      wake.closeUnsafe();
      const result = yield* Effect.result(pass);
      if (Result.isFailure(result)) {
        failed(result.failure.cause);
        yield* backoff(5000);
      }
    }
  });

  return {
    now,
    idle,
    backoff,
    ready,
    run,
    stopped: () => stopped,
    pause: (ms: number) => {
      pausedUntil = Math.max(pausedUntil, now() + ms);
    },
    nudge: () => {
      wake.openUnsafe();
    },
    stop: () => {
      stopped = true;
      wake.openUnsafe();
    },
  };
});

type Job = {
  run: Effect.Effect<void>;
  stop: () => void;
};

export const launch = Effect.fn("ContentIndexLoop.launch")(function* (
  job: Job,
  cancel?: () => void,
) {
  const fiber = yield* Effect.forkScoped(job.run);
  yield* Effect.addFinalizer(() => {
    job.stop();
    cancel?.();
    return Fiber.join(fiber);
  });
});
