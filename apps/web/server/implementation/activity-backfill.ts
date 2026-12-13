import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import {
  AuditActivity,
  type AuditSnapshot,
  type PlannedEvent,
  type SkipReason,
} from "../audit-activity";

export type BackfillOutcome =
  | { kind: "done-before" }
  | { kind: "stopped" }
  | {
      kind: "finished";
      written: number;
      skipped: Partial<Record<SkipReason | "missing", number>>;
      ms: number;
    };

export type Marker = {
  cutoff: number;
  idOffset: number;
  nextAuditId: number;
  finishedAt: number | null;
};

export type Options = {
  dataRoot: string;
  batchSize?: number;
  shouldStop?: () => boolean;
};
type Read<A> = Effect.Effect<A, DriveFailure>;

export class Store extends Context.Service<
  Store,
  {
    readonly flush: Effect.Effect<void>;
    readonly marker: Read<Marker | null>;
    readonly claim: (now: number) => Read<Marker>;
    readonly snapshot: (cutoff: number) => Read<AuditSnapshot>;
    readonly writable: (path: string) => boolean;
    readonly write: (
      root: string,
      marker: Marker,
      batch: readonly PlannedEvent[],
      next: number,
    ) => Read<{ written: number; missing: number }>;
    readonly pause: Effect.Effect<void>;
    readonly finish: (offset: number, now: number) => Read<void>;
  }
>()("@nimbus/web/server/implementation/activity-backfill/Store") {}

export const run = Effect.fn("ActivityBackfill.run")(function* (
  options: Options,
): Effect.fn.Return<BackfillOutcome, DriveFailure, Store> {
  const store = yield* Store;
  const started = yield* Clock.currentTimeNanos;
  const earlier = yield* store.marker;
  if (earlier && earlier.finishedAt !== null) return { kind: "done-before" };
  yield* store.flush;
  const marker = yield* store.claim(yield* Clock.currentTimeMillis);
  if (marker.finishedAt !== null) return { kind: "done-before" };
  const plan = AuditActivity.plan(yield* store.snapshot(marker.cutoff));
  yield* store.pause;
  const skipped: Partial<Record<SkipReason | "missing", number>> = {
    ...plan.skipped,
  };
  const pending = plan.events
    .filter((event) => event.auditId >= marker.nextAuditId)
    .filter((event) => {
      if (store.writable(event.path)) return true;
      skipped.unreadable = (skipped.unreadable ?? 0) + 1;
      return false;
    });
  const size = options.batchSize ?? 500;
  let written = 0;
  for (let index = 0; index < pending.length; index += size) {
    if (options.shouldStop?.()) return { kind: "stopped" };
    const batch = pending.slice(index, index + size);
    const last = batch.at(-1);
    if (!last) break;
    const result = yield* store.write(
      options.dataRoot,
      marker,
      batch,
      last.auditId + 1,
    );
    written += result.written;
    if (result.missing)
      skipped.missing = (skipped.missing ?? 0) + result.missing;
    yield* store.pause;
  }
  yield* store.finish(marker.idOffset, yield* Clock.currentTimeMillis);
  return {
    kind: "finished",
    written,
    skipped,
    ms: Math.round(
      Number((yield* Clock.currentTimeNanos) - started) / 1_000_000,
    ),
  };
});
