import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { requestClock } from "../testing/request-clock";
import * as FileWatcher from "./file-watcher";

function fixture() {
  const events: string[] = [];
  const clock = requestClock();
  const flushed = Promise.withResolvers<void>();
  const host = {
    startSearch: () => events.push("search"),
    stopSearch: () => events.push("stop search"),
    startContent: () => events.push("content"),
    stopContent: async () => {
      clock.dispatched();
      await flushed.promise;
      events.push("stop content");
    },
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
    flushed.resolve();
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
