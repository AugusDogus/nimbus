import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { UpdateRefusal, UpdateFailure } from "../contracts/updates";

export function answer<A, B>(
  effect: Effect.Effect<A, UpdateRefusal>,
  onSuccess: (value: A) => B,
) {
  return Effect.runPromise(
    effect.pipe(
      Effect.match({
        onSuccess,
        onFailure: ({ message }) => ({ ok: false, message }) as const,
      }),
    ),
  );
}

export async function runPrune<A>(program: Effect.Effect<A, UpdateFailure>) {
  const result = await Effect.runPromise(Effect.result(program));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
