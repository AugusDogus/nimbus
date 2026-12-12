import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { passwordList } from "../password-list";
import { make, PasswordFailure } from "./passwords";

const failure = new PasswordFailure({
  cause: "offline",
  message: "Request failed.",
});

it.effect("reveals the password once even if refreshing the list fails", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const change = make({
      create: () => Effect.succeed({ token: "once" }),
      revoke: () => Effect.void,
      refresh: (key) =>
        Effect.andThen(
          Effect.sync(() => events.push(...key)),
          failure,
        ),
    });
    const result = yield* change({
      command: {
        kind: "create",
        name: "phone",
        reveal: (token) => events.push(token),
      },
      reactivityKeys: passwordList,
    });
    expect(events).toEqual(["once", "appPasswords"]);
    expect(Result.isFailure(result)).toBe(true);
  }),
);

it.effect("a failed revoke skips the list refresh", () =>
  Effect.gen(function* () {
    const change = make({
      create: () => expect.fail("Unexpected create"),
      revoke: () => failure,
      refresh: () => expect.fail("A failed write must not refresh the list"),
    });
    const denied = yield* Effect.flip(
      change({
        command: { kind: "revoke", id: "other" },
        reactivityKeys: passwordList,
      }),
    );
    expect(denied).toBe(failure);
  }),
);
