import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import type { LifecycleMessage } from "../supervisor/supervision";
import type { ServerFailure } from "../contracts/server";

export type Recovery = Extract<LifecycleMessage, { kind: "recover" }>;

export class ServerHost extends Context.Service<
  ServerHost,
  {
    readonly catalogs: Effect.Effect<void, never, Scope.Scope>;
    readonly cleanup: Effect.Effect<void>;
    readonly backfill: (stopping: () => boolean) => Effect.Effect<void>;
    readonly recover: (request: Recovery) => Effect.Effect<void>;
    readonly stop: Effect.Effect<void, ServerFailure>;
    readonly collect: Effect.Effect<void>;
    readonly report: Effect.Effect<void>;
    readonly force: Effect.Effect<void>;
    readonly flush: Effect.Effect<void>;
  }
>()("@nimbus/web/server/implementation/server-lifecycle/ServerHost") {}

const reportDefect = (job: string) =>
  Effect.tapDefect((defect) =>
    Effect.logError(`Nimbus ${job} failed unexpectedly.`, defect),
  );

export const serve = Effect.fn("ServerLifecycle.serve")(function* (
  incoming: Queue.Dequeue<LifecycleMessage>,
  workers: Scope.Closeable,
  replacing: boolean,
) {
  const host = yield* ServerHost;
  const active = yield* Latch.make(!replacing);
  const draining = yield* Latch.make();
  const deadline = yield* FiberHandle.make<void>();
  let earliest = Number.POSITIVE_INFINITY;
  const stopping = () => Latch.isOpen(draining);

  const receive = Effect.fn("ServerLifecycle.receive")(function* (
    message: LifecycleMessage,
  ) {
    if (message.kind === "drain") {
      if (message.deadline >= earliest) return;
      earliest = message.deadline;
      const remaining = earliest - (yield* Clock.currentTimeMillis);
      yield* FiberHandle.run(
        deadline,
        Effect.delay(host.force, Math.max(0, remaining)),
      );
      yield* draining.open;
    } else if (!stopping()) {
      if (message.kind === "active") yield* active.open;
      else
        yield* host
          .recover(message)
          .pipe(reportDefect("crash recovery"), Effect.forkIn(workers));
    }
  });

  yield* Queue.take(incoming).pipe(
    Effect.flatMap(receive),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );

  const startJobs = Effect.fn("ServerLifecycle.startJobs")(function* () {
    yield* active.await;
    if (stopping()) return;
    yield* host.catalogs.pipe(reportDefect("library catalog setup"));
    const cleanup = yield* FiberHandle.make<void>();
    yield* FiberHandle.run(
      cleanup,
      host.cleanup.pipe(reportDefect("hourly cleanup"), Effect.uninterruptible),
      {
        onlyIfMissing: true,
      },
    ).pipe(Effect.repeat(Schedule.fixed("1 hour")), Effect.forkScoped);
    yield* host
      .backfill(stopping)
      .pipe(
        reportDefect("file history backfill"),
        Effect.uninterruptible,
        Effect.forkScoped,
      );
  });
  yield* startJobs().pipe(
    Scope.provide(workers),
    Effect.forkIn(workers, { startImmediately: true }),
  );
  yield* draining.await;

  const stopped = yield* Effect.forkChild(host.stop, {
    startImmediately: true,
  });
  yield* host.report.pipe(
    Effect.repeat(Schedule.fixed("10 seconds")),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* host.collect.pipe(Effect.delay("2 seconds"), Effect.forkScoped);
  yield* Scope.close(workers, Exit.void);
  yield* Fiber.join(stopped);
  yield* host.flush;
});
