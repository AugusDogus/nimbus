import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as ServerConfig from "./server-config";

const configured = (values: Record<string, string>) =>
  ServerConfig.read().pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))),
  );

it.effect(
  "rejects invalid ports before checking the authentication secret",
  () =>
    Effect.gen(function* () {
      const invalid = yield* Effect.flip(configured({ PORT: "65536" }));
      expect(invalid.message).toContain("PORT must be");
      const unknown = yield* Effect.flip(configured({ PORT: "0" }));
      expect(unknown.message).toContain("Set BETTER_AUTH_URL");
    }),
);

it.effect(
  "requires a secret and keeps the configured value out of returned settings",
  () =>
    Effect.gen(function* () {
      const secret = "private-value";
      const missing = yield* Effect.flip(
        configured({ BETTER_AUTH_SECRET: secret }),
      );
      expect(missing.message).toContain("BETTER_AUTH_SECRET");
      expect(missing.message).not.toContain(secret);
      const settings = yield* configured({
        BETTER_AUTH_SECRET: secret.repeat(3),
      });
      expect(settings).toEqual({
        port: 3000,
        url: "http://localhost:3000",
        mode: "development",
        proxies: undefined,
        retention: undefined,
      });
    }),
);
