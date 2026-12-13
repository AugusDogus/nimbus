import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { readJsonObjectEffect, readFormEffect } from "./http";

const registration = (body: string) =>
  new Request("https://test.invalid/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });

it.effect(
  "distinguishes invalid JSON and non-object metadata without echoing the body",
  () =>
    Effect.gen(function* () {
      const malformed = yield* readJsonObjectEffect(
        registration('{"private":'),
      );
      const list = yield* readJsonObjectEffect(registration('["private"]'));
      expect(malformed).toMatchObject({
        ok: false,
        error: {
          status: 400,
          description: "The request body is not valid JSON.",
        },
      });
      expect(list).toMatchObject({
        ok: false,
        error: {
          status: 400,
          description: "The request body must be a JSON object.",
        },
      });
    }),
);

it.effect(
  "rejects duplicate OAuth parameters before authenticating clients",
  () =>
    Effect.gen(function* () {
      const result = yield* readFormEffect(
        new Request("https://test.invalid/oauth/token", {
          method: "POST",
          body: new URLSearchParams([
            ["client_id", "first"],
            ["client_id", "second"],
          ]),
        }),
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          status: 400,
          error: "invalid_request",
          description: 'The "client_id" parameter must not be repeated.',
        },
      });
    }),
);

it.effect("applies the body limit before parsing registration metadata", () =>
  Effect.gen(function* () {
    const result = yield* readJsonObjectEffect(registration("x".repeat(65537)));
    expect(result).toMatchObject({
      ok: false,
      error: { status: 413, error: "invalid_request" },
    });
  }),
);
