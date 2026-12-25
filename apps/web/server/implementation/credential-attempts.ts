import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { check } from "@nimbus/api/drive-runtime";
import type { RateLimiter } from "../rate-limit";

export const makeAttempts = (
  failures: Pick<RateLimiter, "check" | "consume">,
) => {
  const verifying = new Map<string, number>();

  const begin = (key: string) =>
    check("check credential budget", () => {
      const count = (verifying.get(key) ?? 0) + 1;
      const decision = failures.check(key, undefined, count);
      if (decision.allowed) verifying.set(key, count);
      return decision;
    });

  const settle = (key: string, rejected: boolean) =>
    check("settle credential attempt", () => {
      const count = (verifying.get(key) ?? 1) - 1;
      if (count > 0) verifying.set(key, count);
      else verifying.delete(key);
      if (rejected) failures.consume(key);
    });

  const failEffect = Effect.fn("CredentialAttempts.fail")((key: string) =>
    Effect.asVoid(
      check("count credential attempt", () => failures.consume(key)),
    ),
  );

  const runEffect = Effect.fn("CredentialAttempts.run")(
    <A, E, R>(key: string, verify: Effect.Effect<A | null, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const decision = yield* begin(key);
          if (!decision.allowed)
            return { kind: "throttled", ...decision } as const;
          const result = yield* Effect.exit(restore(verify));
          yield* settle(key, Exit.isSuccess(result) && result.value === null);
          if (Exit.isFailure(result))
            return yield* Effect.failCause(result.cause);
          if (result.value === null) return { kind: "rejected" } as const;
          return { kind: "verified", value: result.value } as const;
        }),
      ),
  );
  return { failEffect, runEffect };
};
