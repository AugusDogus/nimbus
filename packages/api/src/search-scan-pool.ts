/**
 * Scan workers for large indexes: each scans its share of a layout's slots
 * (search-scan.ts) in parallel, reading the layout in place from shared
 * memory. A layout is never changed after compaction except for its `dead`
 * marks, which only grow, so a worker can scan while the index changes;
 * the caller compares the index's change counter before and after and
 * answers again on its own thread when it moved.
 *
 * One scan runs at a time, so many users' searches take turns on the same few
 * threads instead of multiplying them. A newer scan, or `stop`, ends the
 * running one within about a thousand matches per worker, and starts only
 * once every worker has let go of it, so the workers can share one scratch
 * space instead of each keeping its own.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "./contracts/drive";
import { check } from "./implementation/drive";
import type { SearchIndex, SearchRequest, SearchResult } from "./search-index";
import {
  ScanCounts,
  ScanScratch,
  splitRanges,
  type CompactRanks,
  type ScanPlan,
  type SearchLayout,
} from "./search-scan";

/** Messages to a scan worker. */
export type ScanWorkerInbound =
  | {
      type: "layout";
      generation: number;
      layout: SearchLayout;
      /** Shared by every worker; see the module comment. */
      scratch: ScanScratch;
    }
  | { type: "drop"; generation: number }
  | {
      type: "scan";
      job: number;
      generation: number;
      plan: ScanPlan;
      limit: number;
      /** Int32 slot 0 holds the job that may run; anything else stops it. */
      control: Int32Array;
    };

/** Messages from a scan worker. */
export type ScanWorkerOutbound =
  | { type: "ranks"; job: number; ranks: CompactRanks }
  | { type: "stopped"; job: number }
  | { type: "failed"; job: number; message: string };

export type ScanOutcome =
  | { ok: true; ranks: CompactRanks }
  | { ok: false; reason: "stopped" }
  | { ok: false; reason: "failed"; message: string };

/** A layout's arrays live on shared memory, so workers can read them in place. */
export const isShared = (layout: SearchLayout) =>
  layout.folded.buffer instanceof SharedArrayBuffer &&
  layout.dead.buffer instanceof SharedArrayBuffer;

/** Name bytes a scan would read, to choose between this thread and the pool. */
export function scanBytes(layout: SearchLayout, plan: ScanPlan) {
  let bytes = 0;
  for (const range of plan.ranges)
    bytes +=
      (layout.foldedStarts[range.end] ?? 0) -
      (layout.foldedStarts[range.first] ?? 0);
  return bytes * Math.max(1, plan.terms.length + 1);
}

type Running = {
  job: number;
  /** Workers yet to report, whether the scan was stopped or not. */
  waiting: number;
  parts: CompactRanks[];
  limit: number;
  plan: ScanPlan;
  scratch: ScanScratch;
  /** The caller may already have its outcome while workers are still finishing. */
  result: Deferred.Deferred<ScanOutcome>;
  drained: Deferred.Deferred<void>;
};

/** Merge the workers' best ranks into one sorted list of at most `limit`. */
function merge(parts: CompactRanks[], limit: number): CompactRanks {
  let total = 0;
  let count = 0;
  for (const part of parts) {
    total += part.total;
    count += part.best.length;
  }
  const best = new Float64Array(count);
  let at = 0;
  for (const part of parts) {
    best.set(part.best, at);
    at += part.best.length;
  }
  best.sort();
  const counts = ScanCounts.none(parts[0]?.counts.terms.length ?? 0);
  for (const part of parts) ScanCounts.add(counts, part.counts);
  return { best: best.subarray(0, limit), total, counts };
}

export type ScanWorkerPort = {
  postMessage(message: ScanWorkerInbound): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<ScanWorkerOutbound>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
};

export function createScanPool(spawn: () => ScanWorkerPort, size: number) {
  const workers = Array.from({ length: size }, spawn);
  const control = new Int32Array(new SharedArrayBuffer(4));
  let published: {
    layout: SearchLayout;
    generation: number;
    scratch: ScanScratch;
  } | null = null;
  let nextGeneration = 1;
  let nextJob = 1;
  let running: Running | null = null;
  let broken: string | null = null;

  const post = (worker: ScanWorkerPort, message: ScanWorkerInbound) =>
    worker.postMessage(message);

  /** Give the caller its outcome now; the job stays until its workers drain. */
  const settle = (job: Running, outcome: ScanOutcome) => {
    Deferred.doneUnsafe(job.result, Effect.succeed(outcome));
  };

  const reported = (job: Running) => {
    if (--job.waiting > 0) return;
    ScanScratch.clearBoosts(job.scratch, job.plan);
    if (running === job) running = null;
    if (!Deferred.isDoneUnsafe(job.result))
      settle(job, { ok: true, ranks: merge(job.parts, job.limit) });
    Deferred.doneUnsafe(job.drained, Effect.void);
  };

  for (const worker of workers) {
    worker.onmessage = (event: MessageEvent<ScanWorkerOutbound>) => {
      const message = event.data;
      const job = running;
      if (!job || message.job !== job.job) return;
      if (message.type === "failed")
        settle(job, { ok: false, reason: "failed", message: message.message });
      else if (message.type === "stopped")
        settle(job, { ok: false, reason: "stopped" });
      else job.parts.push(message.ranks);
      reported(job);
    };
    worker.onerror = (event) =>
      failPool(`A search scan worker stopped: ${event.message}`);
  }

  function failPool(message: string) {
    broken = message;
    Atomics.store(control, 0, 0);
    const job = running;
    if (!job) return;
    running = null;
    settle(job, { ok: false, reason: "failed", message });
    Deferred.doneUnsafe(job.drained, Effect.void);
  }

  /** `layout` as the workers know it, sending it to them first if needed. */
  const publish = (layout: SearchLayout) => {
    if (published?.layout === layout) return published;
    const previous = published?.generation;
    const next = {
      layout,
      generation: nextGeneration++,
      scratch: ScanScratch.for(layout, true),
    };
    for (const worker of workers) {
      post(worker, { type: "layout", ...next });
      if (previous !== undefined)
        post(worker, { type: "drop", generation: previous });
    }
    published = next;
    return next;
  };

  /** Stop the running job; its caller hears now, its workers drain on their own. */
  const stopRunning = () => {
    Atomics.store(control, 0, 0);
    if (running) settle(running, { ok: false, reason: "stopped" });
  };

  function dispatch(
    job: number,
    layout: SearchLayout,
    plan: ScanPlan,
    limit: number,
  ) {
    const { generation, scratch } = publish(layout);
    const groups = splitRanges(layout, plan.ranges, workers.length);
    if (groups.length === 0)
      return Effect.succeed<ScanOutcome>({
        ok: true,
        ranks: {
          best: new Float64Array(0),
          total: 0,
          counts: ScanCounts.none(plan.terms.length),
        },
      });
    ScanScratch.setBoosts(scratch, plan);
    Atomics.store(control, 0, job);
    const result = Deferred.makeUnsafe<ScanOutcome>();
    running = {
      job,
      waiting: groups.length,
      parts: [],
      limit,
      plan,
      scratch,
      result,
      drained: Deferred.makeUnsafe<void>(),
    };
    groups.forEach((ranges, index) => {
      const worker = workers[index];
      if (worker)
        post(worker, {
          type: "scan",
          job,
          generation,
          plan: { ...plan, ranges },
          limit,
          control,
        });
    });
    return Deferred.await(result);
  }

  const scanEffect = Effect.fn("SearchPool.scan")(function* (
    layout: SearchLayout,
    plan: ScanPlan,
    limit: number,
  ): Effect.fn.Return<ScanOutcome, DriveFailure> {
    if (!isShared(layout))
      return {
        ok: false,
        reason: "failed",
        message:
          "The index layout is not on shared memory, so scan workers cannot read it.",
      };
    stopRunning();
    const job = nextJob++;
    while (running) {
      yield* Deferred.await(running.drained);
      if (nextJob !== job + 1) return { ok: false, reason: "stopped" };
    }
    if (broken !== null)
      return { ok: false, reason: "failed", message: broken };
    const wait = yield* check("dispatch search scan", () =>
      dispatch(job, layout, plan, limit),
    ).pipe(
      Effect.tapError(() =>
        Effect.sync(() =>
          failPool("A scan worker could not receive its request."),
        ),
      ),
    );
    return yield* wait.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (running?.job === job) stopRunning();
        }),
      ),
    );
  });

  const stop = () => {
    nextJob++;
    stopRunning();
  };

  return {
    size,
    scanEffect,
    scan: (layout: SearchLayout, plan: ScanPlan, limit: number) =>
      scanEffect(layout, plan, limit).pipe(
        Effect.mapError(({ cause }) => cause),
        Effect.runPromise,
      ),

    /** End the running scan, if any; its promise resolves as stopped. */
    stop,

    close() {
      stop();
      failPool("The search scan pool has closed.");
      for (const worker of workers) worker.terminate();
    },
  };
}

export type ScanPool = ReturnType<typeof createScanPool>;

/**
 * Below this many name bytes to read, a scan on the calling thread beats
 * handing it to workers. Measured with the search benchmark; see its report.
 */
export const POOL_MIN_BYTES = 4 * 1024 * 1024;

/**
 * Answer `request` from `index`, scanning its compacted names in `pool` when
 * the scan is large enough. If the index changed (or was replaced) while workers scanned, the
 * answer is computed again here from its current state, so results never mix
 * two versions of the tree. Null when the scan was stopped for a newer one.
 */
export const searchWithPoolEffect = Effect.fn("SearchPool.search")(function* (
  /** The index to search; read again after the scan, as a rebuild may replace it. */
  current: () => SearchIndex,
  request: SearchRequest,
  pool: ScanPool | null,
  minBytes = POOL_MIN_BYTES,
) {
  const index = current();
  const before = index.changes;
  let prepared = yield* check("plan search", () =>
    index.prepareSearch(request),
  );
  while (!prepared.done) {
    const { layout, plan, limit, translate, stopped, finish } = prepared;
    // A cursor from the previous layout filters in a way workers cannot.
    if (
      !pool ||
      translate !== null ||
      scanBytes(layout, plan) < minBytes ||
      !isShared(layout)
    ) {
      prepared = yield* check("scan index", () =>
        finish(index.scanHere(layout, plan, limit, translate, stopped)),
      );
      continue;
    }
    const outcome = yield* pool.scanEffect(layout, plan, limit);
    if (!outcome.ok && outcome.reason === "stopped") return null;
    const now = current();
    if (!outcome.ok || now !== index || index.changes !== before)
      return yield* check("repeat search after index change", () =>
        now.search(request),
      );
    prepared = yield* check("rank matching names", () => finish(outcome.ranks));
  }
  return prepared.done;
});

export const searchWithPool = (
  current: () => SearchIndex,
  request: SearchRequest,
  pool: ScanPool | null,
  minBytes = POOL_MIN_BYTES,
): Promise<SearchResult | null> =>
  searchWithPoolEffect(current, request, pool, minBytes).pipe(
    Effect.mapError(({ cause }) => cause),
    Effect.runPromise,
  );
