import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { openQueryVectors } from "../content-query-vectors";
import { requestClock } from "../testing/request-clock";

it.effect(
  "a query deadline ends its wait but a later search receives the original embedding",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const answer = yield* Deferred.make<Float32Array>();
      const requests: string[] = [];
      const queries = openQueryVectors({
        now: () => 1000,
        budgetMs: 100,
        embed: Effect.fn("QueryTest.embed")(function* (text: string) {
          requests.push(text);
          clock.dispatched();
          return {
            type: "done" as const,
            value: yield* Deferred.await(answer),
          };
        }),
      });
      const first = yield* clock.fork(queries.vector(" rent ", 1000));
      yield* clock.advance(100);
      expect(yield* Fiber.join(first)).toBeNull();
      const vector = new Float32Array([1]);
      yield* Deferred.succeed(answer, vector);
      expect(yield* queries.vector("rent", 1000)).toBe(vector);
      expect(yield* queries.vector("rent", 0)).toBe(vector);
      expect(requests).toEqual(["rent"]);
    }),
);

it.effect(
  "evicts the least recently used vector and retries a failed lookup after resting",
  () =>
    Effect.gen(function* () {
      let now = 0;
      const requests: string[] = [];
      const queries = openQueryVectors({
        now: () => now,
        cacheSize: 2,
        restMs: 1000,
        embed: (text) =>
          Effect.sync(() => {
            requests.push(text);
            if (requests.length === 1)
              return { type: "failed" as const, message: "unavailable" };
            return { type: "done" as const, value: new Float32Array([1]) };
          }),
      });
      expect(yield* queries.vector("a", now)).toBeNull();
      expect(yield* queries.vector("b", now)).toBeNull();
      now = 1000;
      for (const text of ["a", "b", "a", "c", "a", "b"])
        yield* queries.vector(text, now);
      expect(requests).toEqual(["a", "a", "b", "c", "b"]);
    }),
);
