import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ServerFailure } from "../contracts/server";

const portConfig = Config.String("PORT").pipe(Config.withDefault("3000"));
const urlConfig = Config.option(Config.String("BETTER_AUTH_URL"));
const authSecret = Config.option(Config.Redacted("BETTER_AUTH_SECRET"));
const modeConfig = Config.String("NODE_ENV").pipe(
  Config.withDefault("development"),
);
const proxies = Config.option(Config.String("NIMBUS_TRUSTED_PROXIES"));
const retention = Config.option(Config.String("NIMBUS_AUDIT_RETENTION_DAYS"));

export const read = Effect.fn("ServerConfig.read")(function* () {
  const port = Number(yield* portConfig);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    return yield* new ServerFailure({
      message:
        "PORT must be a number between 0 and 65535, where 0 listens on any free port.",
    });
  const url = Option.getOrUndefined(yield* urlConfig);
  if (port === 0 && !url)
    return yield* new ServerFailure({
      message:
        "PORT is 0, so Nimbus would listen on a port it cannot know in advance. Set BETTER_AUTH_URL to the address Nimbus is reached at. Nimbus did not start.",
    });
  const secret = yield* authSecret;
  if (Option.isNone(secret) || Redacted.value(secret.value).length < 32)
    return yield* new ServerFailure({
      message:
        "Set BETTER_AUTH_SECRET to a random value of at least 32 characters. Run bun run setup for local setup.",
    });
  return {
    port,
    url: url ?? `http://localhost:${port}`,
    mode: yield* modeConfig,
    proxies: Option.getOrUndefined(yield* proxies),
    retention: Option.getOrUndefined(yield* retention),
  };
});
