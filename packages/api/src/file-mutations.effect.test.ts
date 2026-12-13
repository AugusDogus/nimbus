import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DriveFailure } from "./contracts/drive";
import { withMutation, withMutationPreconditionEffect } from "./file-mutations";

it.effect(
  "isolates concurrent WebDAV preconditions and releases a denied path",
  () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const write = (path: string) =>
        withMutation(
          [path],
          { userId: "owner" },
          Effect.sync(() => writes.push(path)),
        );
      const stale = new DriveFailure({
        operation: "check precondition",
        cause: "stale etag",
      });
      const [denial] = yield* Effect.all(
        [
          Effect.flip(withMutationPreconditionEffect(stale, write("one"))),
          withMutationPreconditionEffect(Effect.void, write("two")),
        ],
        { concurrency: 2 },
      );
      expect(denial).toBe(stale);
      expect(writes).toEqual(["two"]);
      yield* write("one");
      expect(writes).toEqual(["two", "one"]);
    }),
);
