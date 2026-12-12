import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";
import * as ProcessPool from "./process-pool";

function fixture() {
  const clock = requestClock();
  const events: string[] = [];
  const blocked = Promise.withResolvers<void>();
  const pool = ProcessPool.make<string, { type: "done" }>({
    size: 1,
    jobsPerChild: 2,
    failed: "could not send",
    retire: () => () => undefined,
    timeout: () => "deadline",
    start: (answer) => {
      events.push("start");
      return {
        send: async (message) => {
          events.push(message);
          clock.dispatched();
          if (message === "blocked") return blocked.promise;
          if (message === "ok") answer({ type: "done" });
        },
        kill: () => {
          events.push("kill");
        },
      };
    },
  });
  return { clock, events, pool, blocked };
}

it.effect(
  "a deadline retires the process before another request gets its permit",
  () =>
    Effect.gen(function* () {
      const { clock, pool, events } = fixture();
      const first = yield* clock.fork(pool.submit("stalled", 1000));
      yield* clock.advance(1000);
      expect(yield* Fiber.join(first)).toEqual({
        type: "timeout",
        message: "deadline",
      });
      expect(yield* pool.submit("ok", 1000)).toEqual({ type: "done" });
      yield* pool.submit("ok", 1000);
      expect(events).toEqual([
        "start",
        "stalled",
        "kill",
        "start",
        "ok",
        "ok",
        "kill",
      ]);
    }),
);

it.effect("shutdown completes a pending job and prevents respawning", () =>
  Effect.gen(function* () {
    const { clock, pool, events } = fixture();
    const first = yield* clock.fork(pool.submit("stalled", 1000));
    pool.close();
    pool.close();
    expect((yield* Fiber.join(first)).type).toBe("failed");
    expect((yield* pool.submit("ok", 1000)).type).toBe("failed");
    expect(events).toEqual(["start", "stalled", "kill"]);
  }),
);

it.effect(
  "shutdown releases a writer still waiting for the subprocess to read stdin",
  () =>
    Effect.gen(function* () {
      const { clock, pool, blocked } = fixture();
      const job = yield* clock.fork(pool.submit("blocked", 1000));
      pool.close();
      yield* clock.advance(1000);
      const result = yield* Fiber.join(job);
      blocked.resolve();
      expect(result.type).toBe("failed");
    }),
);
