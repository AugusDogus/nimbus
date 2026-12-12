import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DriveFailure } from "../contracts/drive";
import { Mutations, commit } from "./mutations";

function setup(precondition: Effect.Effect<void, DriveFailure>) {
  const events: string[] = [];
  const host: Mutations["Service"] = {
    acquire: () =>
      Effect.sync(() => {
        events.push("acquire");
        return () => {
          events.push("release");
        };
      }),
    unlocked: () =>
      Effect.sync(() => {
        events.push("locks");
      }),
    precondition: Effect.andThen(
      Effect.sync(() => events.push("verify")),
      precondition,
    ),
  };
  const run = <A, E>(op: Effect.Effect<A, E>) =>
    commit(
      [{ space: "drive", path: "docs" }],
      ["docs"],
      { userId: "owner" },
      op,
    ).pipe(Effect.provideService(Mutations, host));
  return { events, run };
}

it.effect(
  "checks locks and preconditions under the grant and releases on denial",
  () =>
    Effect.gen(function* () {
      const refusal = new DriveFailure({ operation: "verify", cause: "stale" });
      const { events, run } = setup(refusal);
      const error = yield* Effect.flip(
        run(Effect.sync(() => events.push("write"))),
      );
      expect(error).toBe(refusal);
      expect(events).toEqual(["acquire", "locks", "verify", "release"]);
    }),
);

it.effect(
  "keeps the scopes through a failing write and preserves its cause",
  () =>
    Effect.gen(function* () {
      const { events, run } = setup(Effect.void);
      const failure = new DriveFailure({
        operation: "write",
        cause: "disk full",
      });
      const error = yield* Effect.flip(
        run(
          Effect.andThen(
            Effect.sync(() => events.push("write")),
            failure,
          ),
        ),
      );
      expect(error).toBe(failure);
      expect(events).toEqual([
        "acquire",
        "locks",
        "verify",
        "write",
        "release",
      ]);
    }),
);
