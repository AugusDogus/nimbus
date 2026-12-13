import * as Scope from "effect/Scope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";

export const start = Effect.fn("MediaIndexer.start")(function* (
  next: () => string | undefined,
  prepare: (
    relative: string,
    signal: AbortSignal,
  ) => Effect.Effect<void, DriveFailure>,
  failed: (cause: unknown) => void,
) {
  const clock = yield* Clock.Clock;
  const queued = yield* Latch.make();
  const worker = yield* Scope.fork(yield* Effect.scope);
  const signal = yield* Effect.abortSignal;
  let pausedUntil = 0;

  const take = check("dequeue media file", () => {
    const path = next();
    if (path === undefined) queued.closeUnsafe();
    return path;
  }).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => {
        queued.closeUnsafe();
        failed(failure.cause);
        return undefined;
      }),
    ),
  );

  const step = Effect.fn("MediaIndexer.step")(function* () {
    yield* queued.await;
    yield* Effect.sleep(
      Math.max(250, pausedUntil - clock.currentTimeMillisUnsafe()),
    );
    if (clock.currentTimeMillisUnsafe() < pausedUntil) return;
    const relative = yield* take;
    if (relative === undefined) return;
    yield* prepare(relative, signal).pipe(
      Effect.catch((failure) =>
        Effect.sync(() => {
          if (!signal.aborted) failed(failure.cause);
        }),
      ),
      Effect.uninterruptible,
    );
  });
  yield* Effect.forkIn(Effect.forever(step()), worker);
  return {
    wake: () => queued.openUnsafe(),
    pause(ms: number) {
      pausedUntil = Math.max(pausedUntil, clock.currentTimeMillisUnsafe() + ms);
    },
  };
});
