import * as Effect from "effect/Effect";
import { driveError, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { makeAttempts } from "./implementation/credential-attempts";
import { GuessBudgets } from "./guess-budgets";
import type { RateLimitDecision, RateLimitRule } from "./rate-limit";

export type CredentialAttempt<T> =
  | { kind: "verified"; value: T }
  | { kind: "rejected" }
  | (Extract<RateLimitDecision, { allowed: false }> & { kind: "throttled" });

/**
 * Limits wrong credentials per client. Each attempt holds budget in this process while it is
 * verified, so parallel guesses cannot all pass a check that counts failures only afterwards.
 * Only a wrong one is then written to the budget, so correct requests, which WebDAV clients
 * make many of, never wait for a disk write. Two servers side by side during an update share
 * recorded failures but not attempts being verified, so parallel guesses across both can
 * exceed the limit by at most one server's worth.
 */
export type CredentialAttempts = ReturnType<typeof makeAttempts> & {
  /** Verifies with `verify` (null means wrong credentials) unless `key` is over the limit. */
  run<T>(
    key: string,
    verify: () => Promise<T | null>,
  ): Promise<CredentialAttempt<T>>;
  /** Counts a failure found outside `run`. */
  fail(key: string): void;
};

export const CredentialAttempts = {
  /** Attempts counted as guess budget `name` (see GuessBudgets), which outlives restarts. */
  create(name: string, rule: RateLimitRule): CredentialAttempts {
    const failures = GuessBudgets.limiter(name, rule);
    const attempts = makeAttempts(failures);
    return {
      ...attempts,
      run<T>(key: string, verify: () => Promise<T | null>) {
        return attempts
          .runEffect<T, DriveFailure, never>(
            key,
            io("verify credentials", verify),
          )
          .pipe(Effect.mapError(driveError), Effect.runPromise);
      },
      fail(key) {
        failures.consume(key);
      },
    };
  },
} as const;
