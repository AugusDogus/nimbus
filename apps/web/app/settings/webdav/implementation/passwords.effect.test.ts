import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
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

it.effect(
  "a failed revoke during creation cannot hide the new password or refresh a failed write",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const events: string[] = [];
      const change = make({
        create: Effect.fn("PasswordTest.create")(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(resume);
          return { token: "created" };
        }),
        revoke: () => failure,
        refresh: (key) =>
          Effect.sync(() => {
            events.push(...key);
          }),
      });
      const [created, denied] = yield* Effect.all(
        [
          change({
            command: {
              kind: "create",
              name: "phone",
              reveal: (token) => events.push(token),
            },
            reactivityKeys: passwordList,
          }),
          Effect.gen(function* () {
            yield* Deferred.await(started);
            const error = yield* Effect.flip(
              change({
                command: { kind: "revoke", id: "other" },
                reactivityKeys: passwordList,
              }),
            );
            yield* Deferred.succeed(resume, undefined);
            return error;
          }),
        ],
        { concurrency: 2 },
      );
      expect(denied).toBe(failure);
      expect(Result.isSuccess(created)).toBe(true);
      expect(events).toEqual(["created", "appPasswords"]);
    }),
);
