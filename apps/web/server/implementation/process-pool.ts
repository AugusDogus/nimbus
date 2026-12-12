import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { ProcessFailure, ProcessStartFailure } from "../contracts/process";

type Port<Request> = {
  readonly send: (request: Request) => Promise<void>;
  readonly kill: () => void;
};

type Worker<Request, Reply> = {
  readonly port: Port<Request>;
  jobs: number;
  idle: (() => void) | undefined;
  pending: Deferred.Deferred<Reply, ProcessFailure> | undefined;
};

export function make<Request, Reply extends { type: string }>(host: {
  readonly size: number;
  readonly jobsPerChild: number;
  readonly start: (
    answer: (reply: Reply) => void,
    exit: (reason: string) => void,
  ) => Port<Request>;
  readonly retire: (end: () => void) => () => void;
  readonly timeout: (ms: number) => string;
  readonly failed: string;
  readonly validate?: (request: Request, reply: Reply) => Reply;
}) {
  type Child = Worker<Request, Reply>;
  const slots = Semaphore.makeUnsafe(host.size);
  const live = new Set<Child>();
  const free = new Set<Child>();
  let closed = false;

  function end(child: Child, reason: string) {
    if (!live.delete(child)) return;
    free.delete(child);
    child.idle?.();
    if (child.pending)
      Deferred.doneUnsafe(
        child.pending,
        new ProcessFailure({ message: reason }),
      );
    child.pending = undefined;
    child.port.kill();
  }

  const acquire = Effect.try({
    try: () => {
      for (const child of free) {
        free.delete(child);
        child.idle?.();
        child.idle = undefined;
        return child;
      }
      const child: Child = {
        jobs: 0,
        idle: undefined,
        pending: undefined,
        port: host.start(
          (reply) => {
            if (child.pending)
              Deferred.doneUnsafe(child.pending, Effect.succeed(reply));
          },
          (reason) => end(child, reason),
        ),
      };
      live.add(child);
      return child;
    },
    catch: (cause) =>
      new ProcessStartFailure({
        message: "The worker process could not start.",
        cause,
      }),
  });

  const available = Effect.suspend(() =>
    closed
      ? new ProcessFailure({ message: "The worker pool has stopped." })
      : Effect.void,
  );
  const run = Effect.fn("ProcessPool.run")(function* (
    request: Request,
    ms: number,
    onStart?: () => void,
  ) {
    onStart?.();
    yield* available;
    return yield* Effect.acquireUseRelease(
      acquire,
      (child) => {
        child.jobs++;
        const pending = Deferred.makeUnsafe<Reply, ProcessFailure>();
        child.pending = pending;
        const send = Effect.tryPromise({
          try: () => child.port.send(request),
          catch: (cause) => new ProcessFailure({ message: host.failed, cause }),
        });
        // external: A dead subprocess can leave stdin.flush pending even after exit.
        return Effect.zipWith(
          send,
          Deferred.await(pending),
          (_, reply) => host.validate?.(request, reply) ?? reply,
          { concurrent: true },
        ).pipe(
          Effect.timeoutOrElse({
            duration: ms,
            orElse: () =>
              Effect.succeed({
                type: "timeout",
                message: host.timeout(ms),
              } as const),
          }),
        );
      },
      (child, exit) =>
        Effect.sync(() => {
          child.pending = undefined;
          if (!live.has(child)) return;
          if (
            Exit.isFailure(exit) ||
            exit.value.type === "failed" ||
            exit.value.type === "timeout" ||
            child.jobs >= host.jobsPerChild
          ) {
            end(child, "The worker finished its last job.");
            return;
          }
          free.add(child);
          child.idle = host.retire(() => end(child, "The worker was idle."));
        }),
    );
  });

  const submit = (request: Request, ms: number, onStart?: () => void) =>
    slots.withPermit(run(request, ms, onStart)).pipe(
      Effect.catchTags({
        ProcessFailure: ({ message }) =>
          Effect.succeed({
            type: "failed",
            message,
          } as const),
      }),
    );

  return {
    submit,
    exclusive: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      slots.withPermit(Effect.andThen(available, operation)),
    close: () => {
      closed = true;
      for (const child of live)
        end(child, "The worker pool stopped while processing the request.");
    },
  };
}
