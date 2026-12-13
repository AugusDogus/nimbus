import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type { ServerFailure } from "../contracts/server";

export type ReadinessCheck = "database" | "dataRoot" | "configRoot";
export type ReadinessFailure = { check: ReadinessCheck; reason: string };
export type ReadinessResult = { ready: boolean; failures: ReadinessFailure[] };

type Probe = Effect.Effect<unknown, ServerFailure>;

export const check = Effect.fn("Readiness.check")(function* (
  probes: Record<ReadinessCheck, Probe>,
  timeoutMs: number,
) {
  const checks: ReadinessCheck[] = ["database", "dataRoot", "configRoot"];
  const results = yield* Effect.forEach(
    checks,
    (name) =>
      probes[name].pipe(
        Effect.timeout(timeoutMs),
        Effect.as(Option.none<ReadinessFailure>()),
        Effect.catchTags({
          TimeoutError: () =>
            Effect.succeedSome({
              check: name,
              reason: `Timed out after ${timeoutMs} ms.`,
            }),
          ServerFailure: ({ message }) =>
            Effect.succeedSome({ check: name, reason: message }),
        }),
      ),
    { concurrency: "unbounded" },
  );
  const failures = Array.getSomes(results);
  return { ready: failures.length === 0, failures };
});

export const cached = Effect.fn("Readiness.cached")(function* (
  probe: Effect.Effect<ReadinessResult>,
  ttlMs: number,
) {
  const read = yield* Effect.cachedWithTTL(Effect.timed(probe), (exit) =>
    Exit.isSuccess(exit)
      ? Math.max(0, ttlMs - Duration.toMillis(exit.value[0]))
      : 0,
  );
  return Effect.map(read, ([, result]) => result);
});
