import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { db } from "../server/db";
import { mailConfig, sendMailEffect } from "../server/mail";
import { createNimbusAuthEffects } from "./nimbus-auth";
import { InvalidAuthOrigin } from "../server/contracts/auth-hooks";
import { oidcConfig } from "./oidc-config";
import { SessionCache } from "./session-cache";

const origins = Effect.fn("Auth.origins")(function* () {
  const trusted = yield* Config.String("BETTER_AUTH_TRUSTED_ORIGINS").pipe(
    Config.withDefault(""),
  );
  const trustedOrigins: string[] = [];
  for (const item of trusted.split(",")) {
    const origin = item.trim();
    if (!origin) continue;
    if (!URL.canParse(origin))
      return yield* new InvalidAuthOrigin({
        message: `Invalid BETTER_AUTH_TRUSTED_ORIGINS entry: "${origin}". Use full origins like https://example.com`,
      });
    trustedOrigins.push(new URL(origin).origin);
  }
  const configured = yield* Config.option(Config.String("BETTER_AUTH_URL"));
  const port = yield* Config.String("PORT").pipe(Config.withDefault("3000"));
  const url = new URL(
    Option.getOrElse(configured, () => `http://localhost:${port}`),
  );
  return {
    trustedOrigins,
    origin: Option.isSome(configured)
      ? { kind: "configured" as const, url }
      : { kind: "local-default" as const, url },
  };
});
const { trustedOrigins, origin } = Effect.runSync(origins());

export const allowedOrigins: ReadonlySet<string> = new Set([
  origin.url.origin,
  ...trustedOrigins,
]);

export const auth = createNimbusAuthEffects({
  db,
  oidc: oidcConfig,
  sendMail:
    mailConfig.kind === "smtp"
      ? (message) =>
          sendMailEffect(message).pipe(
            Effect.mapError(
              (cause) =>
                new DriveFailure({
                  operation: "send password reset email",
                  cause,
                }),
            ),
          )
      : null,
  origin,
  trustedOrigins,
});

/**
 * The request's session as `auth.api.getSession` finds it, remembered while that provably still
 * holds on every server process sharing the database (see SessionCache). Read sessions here.
 */
export const sessions = SessionCache.create({
  lookup: (headers) => auth.api.getSession({ headers }),
  epoch: SessionCache.epochOf(db.$client),
});

/** `auth` for code that only reads the request's session, as `createContext` does: through `sessions`. */
export const sessionReader = {
  api: {
    getSession: ({ headers }: { headers: Headers }) => sessions.get(headers),
  },
};
