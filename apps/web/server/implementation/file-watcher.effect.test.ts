import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileWatcher from "./file-watcher";

function fixture() {
  const events: string[] = [];
  const host = {
    startSearch: () => events.push("search"),
    stopSearch: () => events.push("stop search"),
    startContent: () => events.push("content"),
    stopContent: async () => {
      await Promise.resolve();
      events.push("stop content");
    },
    watch: () => ({
      watching: () => true,
      unreadable: () => undefined,
      close: () => events.push("close"),
    }),
    subscribe: () => () => events.push("unsubscribe"),
  };
  return { events, host };
}

it.effect("drains file events before closing the indexes they feed", () =>
  Effect.gen(function* () {
    const { events, host } = fixture();
    yield* Effect.scoped(Layer.build(FileWatcher.layer(host)));
    expect(events).toEqual([
      "search",
      "content",
      "unsubscribe",
      "close",
      "stop content",
      "stop search",
    ]);
  }),
);
