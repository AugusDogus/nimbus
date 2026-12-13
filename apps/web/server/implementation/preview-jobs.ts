import { TRPCError } from "@trpc/server";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

const cancelled = () =>
  new DriveFailure({
    operation: "await preview job",
    cause: new DOMException(
      "The thumbnail request was cancelled.",
      "AbortError",
    ),
  });

export const untilAbort = (signal: AbortSignal, failure = cancelled) =>
  Effect.callback<never, DriveFailure>((resume) => {
    const abort = () => resume(failure());
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });

export function makeLimiter(limit: number, maxQueued: number, busy: string) {
  const admission = Semaphore.makeUnsafe(limit + maxQueued);
  const slots = Semaphore.makeUnsafe(limit);
  const run = Effect.fn("PreviewJobs.run")(function* <A, E, R>(
    task: Effect.Effect<A, E, R>,
    signal?: AbortSignal,
  ) {
    if (signal)
      yield* Effect.raceFirst(slots.takeScoped(1), untilAbort(signal));
    else yield* slots.takeScoped(1);
    if (signal?.aborted) return yield* cancelled();
    return yield* task;
  });
  return Effect.fn("PreviewJobs.admit")(function* <A, E, R>(
    task: Effect.Effect<A, E, R>,
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) return yield* cancelled();
    const result = yield* run(task, signal).pipe(
      Effect.scoped,
      admission.withPermitsIfAvailable(1),
    );
    if (Option.isNone(result))
      return yield* new DriveFailure({
        operation: "admit preview job",
        cause: new TRPCError({ code: "TOO_MANY_REQUESTS", message: busy }),
      });
    return result.value;
  });
}
