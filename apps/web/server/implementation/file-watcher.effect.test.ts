import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import { SearchFailure } from "../contracts/search";
import { requestClock } from "../testing/request-clock";
import * as FileWatcher from "./file-watcher";

function fixture() {
  const events: string[] = [];
  const clock = requestClock();
  const flushed = Latch.makeUnsafe();
  const host = {
    startSearch: () =>
      Effect.sync(() => {
        events.push("search");
      }),
    stopSearch: () => events.push("stop search"),
    startContent: Effect.acquireRelease(
      Effect.sync(() => {
        events.push("content");
      }),
      () =>
        Effect.gen(function* () {
          clock.dispatched();
          yield* flushed.await;
          events.push("stop content");
        }),
    ),
    watch: () => ({
      watching: () => true,
      unreadable: () => undefined,
      close: () => events.push("close"),
    }),
    subscribe: () => () => events.push("unsubscribe"),
  };
  return { events, host, clock, flushed };
}

it.effect("stops events and search before awaiting the content flush", () =>
  Effect.gen(function* () {
    const { events, host, clock, flushed } = fixture();
    const closing = yield* clock.fork(
      Effect.scoped(Layer.build(FileWatcher.layer(host))),
    );
    const beforeFlush = [...events];
    yield* flushed.open;
    yield* Fiber.join(closing);
    expect(beforeFlush).toEqual([
      "content",
      "search",
      "unsubscribe",
      "close",
      "stop search",
    ]);
    expect(events.at(-1)).toBe("stop content");
  }),
);

it.effect(
  "releases the content index if search fails before the watcher starts",
  () =>
    Effect.gen(function* () {
      const { events, host, flushed } = fixture();
      const refusal = new SearchFailure({
        code: "SERVICE_UNAVAILABLE",
        message: "Index unavailable.",
      });
      yield* flushed.open;
      const failed = yield* Layer.build(
        FileWatcher.layer({
          ...host,
          startSearch: () => Effect.fail(refusal),
        }),
      ).pipe(Effect.scoped, Effect.flip);
      expect(failed).toBe(refusal);
      expect(events).toEqual(["content", "stop content"]);
    }),
);
