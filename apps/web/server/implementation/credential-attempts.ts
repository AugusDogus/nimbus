import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { check } from "@nimbus/api/drive-runtime";
import type { RateLimiter } from "../rate-limit";

export const makeAttempts = (
  failures: Pick<RateLimiter, "consume" | "refund">,
) => {
  const consume = (key: string) =>
    check("count credential attempt", () => failures.consume(key));

  const failEffect = Effect.fn("CredentialAttempts.fail")((key: string) =>
    Effect.asVoid(consume(key)),
  );

  const runEffect = Effect.fn("CredentialAttempts.run")(
    <A, E, R>(key: string, verify: Effect.Effect<A | null, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const decision = yield* consume(key);
          if (!decision.allowed)
            return { kind: "throttled", ...decision } as const;
          const result = yield* Effect.exit(restore(verify));
          const refund = check("refund credential attempt", () =>
            failures.refund(key),
          );
          if (Exit.isFailure(result)) {
            yield* refund;
            return yield* Effect.failCause(result.cause);
          }
          if (result.value === null) return { kind: "rejected" } as const;
          yield* refund;
          return { kind: "verified", value: result.value } as const;
        }),
      ),
  );
  return { failEffect, runEffect };
};
