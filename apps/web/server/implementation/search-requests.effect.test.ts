import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";
import type { SearchInbound } from "../search-protocol";
import * as SearchRequests from "./search-requests";

function fixture() {
  const service = SearchRequests.make({
    perCaller: 1,
    total: 1,
    rate: { limit: 5, windowMs: 1000 },
  });
  const clock = requestClock();
  const sent: SearchInbound[] = [];
  const port = Effect.succeed({
    postMessage: (message: SearchInbound) => {
      sent.push(message);
      clock.dispatched();
    },
  });
  const query = service.submit(port, {
    caller: "reader",
    duration: 5000,
    timeout: "Search took too long.",
    message: (id, deadline) => ({
      type: "search",
      id,
      caller: "reader",
      request: {
        query: "notes",
        root: "",
        limit: 10,
        scope: { type: "all" },
        deadline,
      },
    }),
    read: (reply) => (reply.type === "result" ? reply.answer : undefined),
  });
  return { clock, query, sent, service };
}

it.effect(
  "interruption cancels exactly one worker request and returns the slot",
  () =>
    Effect.gen(function* () {
      const { clock, query, sent } = fixture();
      const first = yield* clock.fork(query);
      yield* Fiber.interrupt(first);
      expect(sent).toMatchObject([
        { type: "search", id: 1 },
        { type: "cancel", id: 1 },
      ]);
      const next = yield* clock.fork(query);
      expect(sent.at(-1)).toMatchObject({ type: "search", id: 2 });
      yield* Fiber.interrupt(next);
    }),
);

it.effect("timeout removes the request even if the worker answers late", () =>
  Effect.gen(function* () {
    const { clock, query, sent, service } = fixture();
    const first = yield* clock.fork(Effect.flip(query));
    yield* clock.advance(5000);
    expect((yield* Fiber.join(first)).code).toBe("TIMEOUT");
    service.answer({ type: "error", id: 1, message: "late" });
    expect(sent.at(-1)).toEqual({ type: "cancel", id: 1 });
  }),
);
