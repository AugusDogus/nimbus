import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { makeCache, type Read } from "./file-details";

it.effect(
  "shares successful header reads by version and retries busy or unreadable files",
  () =>
    Effect.gen(function* () {
      const cache = yield* makeCache();
      const busy = new DriveFailure({ operation: "read", cause: "busy" });
      expect(yield* Effect.flip(cache.lookup("one", busy))).toBe(busy);
      const empty: Read = { details: { kind: "none" }, place: null };
      expect(yield* cache.lookup("one", Effect.succeed(empty))).toBe(empty);
      let reads = 0;
      const answer: Read = {
        details: {
          kind: "pdf",
          pages: 1,
          pageSize: { width: 4, height: 5 },
          title: null,
        },
        place: null,
      };
      const read = Effect.sync(() => {
        reads++;
        return answer;
      });
      const result = yield* Effect.all(
        [cache.lookup("one", read), cache.lookup("one", read)],
        { concurrency: "unbounded" },
      );
      expect(result).toEqual([answer, answer]);
      expect(reads).toBe(1);
      yield* cache.lookup("two", read);
      expect(reads).toBe(2);
    }),
);
