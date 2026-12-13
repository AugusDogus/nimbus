import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export const purgeBefore = Effect.fn("AuditLog.purgeBefore")(function* <E>(
  cutoff: number,
  budgetMs: number,
  remove: (cutoff: number, limit: number) => Effect.Effect<number, E>,
  pause: Effect.Effect<void>,
) {
  const started = yield* Clock.currentTimeNanos;
  let removed = 0;
  while (
    Number((yield* Clock.currentTimeNanos) - started) <
    budgetMs * 1_000_000
  ) {
    const deleted = yield* remove(cutoff, 200);
    removed += deleted;
    if (deleted < 200) break;
    yield* pause;
  }
  return removed;
});
