import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { requestClock } from "../testing/request-clock";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import * as MediaIndexer from "./media-indexer";

it.effect(
  "pauses media work, recovers after a failed file and drains before closing",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const pending = ["missing", "song"];
      const events: string[] = [];
      const prepare = Effect.fn("Test.prepare")(function* (
        path: string,
        signal: AbortSignal,
      ) {
        events.push(path);
        if (path === "missing")
          return yield* new DriveFailure({
            operation: "prepare",
            cause: "gone",
          });
        yield* Effect.callback<void>((resume) => {
          signal.addEventListener(
            "abort",
            () => {
              events.push("aborted");
              resume(Effect.void);
            },
            { once: true },
          );
        });
        events.push("drained");
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => events.push("closed")),
          );
          const index = yield* MediaIndexer.start(
            () => pending.shift(),
            prepare,
            () => events.push("failed"),
          );
          index.pause(1000);
          index.wake();
          clock.dispatched();
          yield* clock.advance(999);
          expect(events).toEqual([]);
          yield* clock.advance(1);
          expect(events).toEqual(["missing", "failed"]);
          yield* clock.advance(250);
          expect(events.at(-1)).toBe("song");
        }),
      );
      expect(events.slice(-3)).toEqual(["aborted", "drained", "closed"]);
    }),
);
