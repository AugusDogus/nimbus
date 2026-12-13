import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { requestClock } from "../testing/request-clock";
import { makeLimiter } from "./preview-jobs";

it.effect(
  "frees a cancelled queue position without starting the job or releasing an active slot",
  () =>
    Effect.gen(function* () {
      const run = makeLimiter(1, 1, "busy");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const signal = yield* Effect.abortSignal;
      const first = yield* run(
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        signal,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const clock = requestClock();
      const caller = yield* Scope.make();
      const queued = yield* Effect.provideService(
        Effect.abortSignal,
        Scope.Scope,
        caller,
      );
      let started = false;
      const waiting = yield* clock.fork(
        Effect.andThen(
          Effect.sync(clock.dispatched),
          run(
            Effect.sync(() => {
              started = true;
            }),
            queued,
          ),
        ),
      );
      expect(
        (yield* Effect.flip(run(Effect.void, signal))).cause,
      ).toMatchObject({ code: "TOO_MANY_REQUESTS" });
      yield* Scope.close(caller, Exit.void);
      expect((yield* Effect.flip(Fiber.join(waiting))).cause).toMatchObject({
        name: "AbortError",
      });
      const next = yield* clock.fork(
        Effect.andThen(
          Effect.sync(clock.dispatched),
          run(Effect.succeed("next"), signal),
        ),
      );
      expect(
        (yield* Effect.flip(run(Effect.void, signal))).cause,
      ).toMatchObject({ code: "TOO_MANY_REQUESTS" });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      expect(yield* Fiber.join(next)).toBe("next");
      expect(started).toBe(false);
    }),
);
