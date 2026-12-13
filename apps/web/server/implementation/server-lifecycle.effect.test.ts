import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { ServerFailure } from "../contracts/server";
import { requestClock } from "../testing/request-clock";
import type { LifecycleMessage } from "../supervisor/supervision";
import { serve, ServerHost } from "./server-lifecycle";

const fixture = Effect.fn("ServerLifecycle.fixture")(function* (
  replacing: boolean,
  stopResult: Effect.Effect<void, ServerFailure> = Effect.void,
) {
  const events: string[] = [];
  const clock = requestClock();
  const incoming = yield* Queue.unbounded<LifecycleMessage>();
  const responses = yield* Latch.make();
  const cleanup = yield* Latch.make();
  const stopped = yield* Latch.make();
  const started = yield* Latch.make();
  const forced = yield* Latch.make();
  const mark = (event: string) =>
    Effect.sync(() => {
      events.push(event);
    });
  const host = ServerHost.of({
    catalogs: Effect.acquireRelease(mark("catalogs"), () =>
      mark("catalogs stopped"),
    ),
    cleanup: mark("cleanup").pipe(
      Effect.andThen(started.open),
      Effect.andThen(cleanup.await),
      Effect.andThen(mark("clean")),
    ),
    backfill: () => mark("backfill"),
    recover: () => mark("recover"),
    stop: mark("stop").pipe(
      Effect.andThen(stopped.open),
      Effect.andThen(responses.await),
      Effect.andThen(stopResult),
    ),
    report: mark("report"),
    collect: mark("collect"),
    force: Effect.asVoid(forced.open),
    flush: mark("flush"),
  });
  const program = Effect.gen(function* () {
    const workers = yield* Scope.fork(yield* Effect.scope, "parallel");
    clock.dispatched();
    yield* serve(incoming, workers, replacing);
  });
  const server = yield* clock.fork(
    program.pipe(Effect.provideService(ServerHost, host), Effect.scoped),
  );
  const drain = (deadline: number) =>
    Queue.offer(incoming, { kind: "drain", deadline });
  return {
    clock,
    events,
    drain,
    incoming,
    server,
    stopped,
    started,
    responses,
    forced,
    cleanup,
  };
});

it.effect(
  "waits for active, skips overlapping cleanup and finishes writes before flush",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture(true);
      yield* f.clock.advance(3_600_000);
      expect(f.events).toEqual([]);
      yield* Queue.offer(f.incoming, { kind: "active" });
      yield* Queue.offer(f.incoming, { kind: "active" });
      yield* f.started.await;
      yield* f.clock.advance(3_600_000);
      expect(f.events).toEqual(["catalogs", "cleanup", "backfill"]);
      yield* f.drain(10_000_000);
      yield* f.stopped.await;
      yield* f.responses.open;
      yield* f.clock.advance(2_000);
      expect(f.events).toContain("catalogs stopped");
      expect(f.events).not.toContain("flush");
      yield* f.cleanup.open;
      yield* Fiber.join(f.server);
      expect(f.events.slice(-2)).toEqual(["clean", "flush"]);
      yield* f.clock.advance(3_600_000);
      expect(f.forced.isOpen()).toBe(false);
    }),
);

it.effect(
  "keeps the earliest deadline even when later signals arrive while responses drain",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      yield* f.cleanup.open;
      yield* f.started.await;
      yield* f.drain(30_000);
      yield* f.stopped.await;
      yield* f.clock.advance(10_000);
      yield* f.drain(12_000);
      yield* f.drain(35_000);
      yield* f.clock.advance(1999);
      expect(f.forced.isOpen()).toBe(false);
      yield* f.clock.advance(1);
      expect(f.forced.isOpen()).toBe(true);
      expect(f.events.filter((event) => event === "report")).toHaveLength(2);
      expect(f.events.filter((event) => event === "stop")).toHaveLength(1);
      expect(f.events).not.toContain("flush");
      yield* f.responses.open;
      yield* Fiber.join(f.server);
      expect(f.events.at(-1)).toBe("flush");
    }),
);

it.effect("never starts exclusive work after drain begins", () =>
  Effect.gen(function* () {
    const f = yield* fixture(true);
    yield* f.drain(30_000);
    yield* f.stopped.await;
    yield* Queue.offer(f.incoming, { kind: "active" });
    yield* f.clock.advance(2_000);
    yield* f.responses.open;
    yield* Fiber.join(f.server);
    expect(f.events).toEqual(["stop", "report", "collect", "flush"]);
  }),
);

it.effect(
  "propagates a failed listener shutdown and cancels reporting and the deadline",
  () =>
    Effect.gen(function* () {
      const refusal = new ServerFailure({ message: "Listener stop failed." });
      const f = yield* fixture(false, refusal);
      yield* f.cleanup.open;
      yield* f.started.await;
      yield* f.drain(30_000);
      yield* f.stopped.await;
      yield* f.responses.open;
      expect(yield* Effect.flip(Fiber.join(f.server))).toBe(refusal);
      yield* f.clock.advance(30_000);
      expect(f.forced.isOpen()).toBe(false);
      expect(f.events).toContain("catalogs stopped");
      expect(f.events).not.toContain("flush");
      expect(f.events.filter((event) => event === "report")).toHaveLength(1);
    }),
);

it.effect(
  "runs another cleanup at the hourly boundary and none after drain starts",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      yield* f.cleanup.open;
      yield* f.started.await;
      yield* f.clock.advance(3_599_999);
      expect(f.events.filter((event) => event === "clean")).toHaveLength(1);
      yield* f.clock.advance(1);
      expect(f.events.filter((event) => event === "clean")).toHaveLength(2);
      yield* f.drain(10_000_000);
      yield* f.stopped.await;
      yield* f.responses.open;
      yield* Fiber.join(f.server);
      yield* f.clock.advance(3_600_000);
      expect(f.events.filter((event) => event === "clean")).toHaveLength(2);
      expect(f.events.filter((event) => event === "backfill")).toHaveLength(1);
    }),
);
