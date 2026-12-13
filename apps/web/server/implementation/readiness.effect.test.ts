import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { ServerFailure } from "../contracts/server";
import { requestClock } from "../testing/request-clock";
import * as Readiness from "./readiness";

it.effect(
  "reports failures in dependency order and times out stalled probes concurrently",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const hung = Effect.andThen(Effect.sync(clock.dispatched), Effect.never);
      const checking = yield* clock.fork(
        Readiness.check(
          {
            database: hung,
            dataRoot: new ServerFailure({ message: "read-only" }),
            configRoot: hung,
          },
          2_000,
        ),
      );
      yield* clock.advance(2_000);
      expect(yield* Fiber.join(checking)).toEqual({
        ready: false,
        failures: [
          { check: "database", reason: "Timed out after 2000 ms." },
          { check: "dataRoot", reason: "read-only" },
          { check: "configRoot", reason: "Timed out after 2000 ms." },
        ],
      });
    }),
);

it.effect(
  "shares in-flight checks and expires an unavailable result five seconds from probe start",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      let attempts = 0;
      const probe = Effect.sync(() => {
        attempts++;
        clock.dispatched();
      });
      const read = yield* Readiness.cached(
        Readiness.check(
          {
            database: probe.pipe(Effect.andThen(Effect.never)),
            dataRoot: Effect.void,
            configRoot: Effect.void,
          },
          2_000,
        ),
        5_000,
      );
      const first = yield* clock.fork(
        Effect.all([read, read], { concurrency: 2 }),
      );
      yield* clock.advance(2_000);
      const [left, right] = yield* Fiber.join(first);
      expect(left).toEqual(right);
      expect(left.ready).toBe(false);
      yield* clock.advance(2_999);
      expect(yield* read).toEqual(left);
      expect(attempts).toBe(1);
      yield* clock.advance(1);
      const next = yield* clock.fork(read);
      yield* clock.advance(2_000);
      yield* Fiber.join(next);
      expect(attempts).toBe(2);
    }),
);
