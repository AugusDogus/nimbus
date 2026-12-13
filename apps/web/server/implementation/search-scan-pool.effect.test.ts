import { expect, it } from "@effect/vitest";
import {
  createSearchIndex,
  type SearchRequest,
} from "@nimbus/api/search-index";
import {
  createScanPool,
  searchWithPoolEffect,
  type ScanWorkerPort,
  type ScanWorkerInbound,
  type ScanWorkerOutbound,
} from "@nimbus/api/search-scan-pool";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";

const request: SearchRequest = {
  query: "notes",
  root: "",
  scope: { type: "all" },
  limit: 3,
  now: 1,
};

function fixture() {
  const clock = requestClock();
  const second = Deferred.makeUnsafe<void>();
  const sent: Extract<ScanWorkerInbound, { type: "scan" }>[] = [];
  const worker: ScanWorkerPort = {
    postMessage: (message) => {
      if (message.type === "scan") {
        sent.push(message);
        clock.dispatched();
        if (sent.length === 2) Deferred.doneUnsafe(second, Effect.void);
      }
    },
    terminate: () => {},
    onerror: null,
    onmessage: null,
  };
  const reply = (data: ScanWorkerOutbound) =>
    worker.onmessage?.(new MessageEvent("message", { data }));
  const pool = createScanPool(() => worker, 1);
  const index = createSearchIndex();
  index.add("notes.txt", "file", 5);
  index.compact();
  const query = searchWithPoolEffect(() => index, request, pool, 0);
  return { clock, query, sent, reply, pool, index, second };
}

it.effect(
  "interrupting a scan stops its workers and waits for their acknowledgement before scratch reuse",
  () =>
    Effect.gen(function* () {
      const { clock, query, sent, reply, pool, index, second } = fixture();
      const first = yield* clock.fork(query);
      yield* Fiber.interrupt(first);
      expect(sent[0]?.control[0]).toBe(0);
      const next = yield* clock.fork(
        Effect.andThen(Effect.sync(clock.dispatched), query),
      );
      expect(sent).toHaveLength(1);
      reply({ type: "stopped", job: 1 });
      yield* Deferred.await(second);
      expect(sent).toHaveLength(2);
      reply({ type: "failed", job: 2, message: "worker failed" });
      expect(yield* Fiber.join(next)).toEqual(index.search(request));
      pool.close();
    }),
);

it.effect(
  "closing a pool settles both the current scan and the scan waiting to reuse its scratch",
  () =>
    Effect.gen(function* () {
      const { clock, query, pool } = fixture();
      const first = yield* clock.fork(query);
      const next = yield* clock.fork(
        Effect.andThen(Effect.sync(clock.dispatched), query),
      );
      pool.close();
      expect(yield* Fiber.join(first)).toBeNull();
      expect(yield* Fiber.join(next)).toBeNull();
    }),
);
