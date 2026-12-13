import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { runAuth } from "./auth-runtime";
import { makeReplayGuard } from "../server/implementation/auth-totp";
import { GuessBudgets } from "../server/guess-budgets";

/**
 * Better Auth accepts an authenticator code for the previous, current and next 30-second
 * step and keeps no record of codes already used, so one code can complete several
 * sign-ins (better-auth/better-auth#10387). RFC 6238 section 5.2 requires refusing a
 * second use. Better Auth still generates and checks every code; this only remembers
 * each account's accepted codes for the 90 seconds they can be valid, and refuses them
 * again. A code is reserved before verification, so two requests sending it at once
 * cannot both pass, and released when verification fails. The record is kept with the guess
 * budgets (GuessBudgets), in the database once the server starts, so every server process
 * refuses a code once used, also across a restart or an update.
 */
const path = "/two-factor/verify-totp";
export const totpReplayGuard = () => {
  const replay = makeReplayGuard(GuessBudgets.spentCodes(), (value) =>
    createHash("sha256").update(value).digest("base64url"),
  );
  return {
    id: "nimbus-totp-replay",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === path,
          handler: createAuthMiddleware((ctx) =>
            runAuth(
              replay.reserve(ctx.request, ctx.body, {
                session: () => getSessionFromCtx(ctx),
                challenge: () =>
                  ctx.getSignedCookie(
                    ctx.context.createAuthCookie("two_factor").name,
                    ctx.context.secret,
                  ),
                verification: (challenge) =>
                  ctx.context.internalAdapter.findVerificationValue(challenge),
              }),
            ),
          ),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === path,
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.context.returned instanceof APIError)
              await runAuth(replay.failed(ctx.request));
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};
