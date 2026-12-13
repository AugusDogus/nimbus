import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { APIError } from "better-auth/api";
import { type DriveFailure } from "@nimbus/api/drive-runtime";
import { AuthRefusal, SignInLimited } from "../server/contracts/auth-hooks";
import { RateLimiter } from "../server/rate-limit";

const refused = Schema.is(AuthRefusal);
const limited = Schema.is(SignInLimited);
const authError = (failure: AuthRefusal | SignInLimited | DriveFailure) => {
  if (limited(failure))
    return new APIError(
      "TOO_MANY_REQUESTS",
      {
        code: "too_many_attempts_for_account",
        message: `Too many sign-in attempts for this account. Wait ${RateLimiter.seconds(failure.retryAfterSeconds)} and try again, or sign in with a passkey. The account is not locked, and your password is unchanged.`,
      },
      { "Retry-After": String(failure.retryAfterSeconds) },
    );
  if (refused(failure))
    return new APIError(
      failure.status,
      failure.code === undefined
        ? { message: failure.message }
        : { message: failure.message, code: failure.code },
    );
  return failure.cause;
};
export const runAuth = <A>(
  program: Effect.Effect<A, AuthRefusal | SignInLimited | DriveFailure>,
) => program.pipe(Effect.mapError(authError), Effect.runPromise);
