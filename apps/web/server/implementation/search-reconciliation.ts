import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import type {
  ReconcileReport,
  UnreadableFolder,
} from "@nimbus/api/search-crawler";
import { createSearchIndex, type SearchIndex } from "@nimbus/api/search-index";
import type { SearchOutbound } from "../search-protocol";

type Host = {
  readonly crawl: (
    index: SearchIndex,
  ) => Effect.Effect<{ unreadableFolders: UnreadableFolder[] }, DriveFailure>;
  readonly change: (
    index: SearchIndex,
    path: string,
  ) => Effect.Effect<void, DriveFailure>;
  readonly reconcile: (
    index: SearchIndex,
    gate: Semaphore.Semaphore,
    pass: number,
  ) => Effect.Effect<ReconcileReport, DriveFailure>;
  readonly post: (
    message: Extract<SearchOutbound, { type: "indexed" | "failed" }>,
  ) => void;
  readonly unreadable: (folders: readonly UnreadableFolder[]) => void;
};

const initialCapacity = 1 << 16;
const maxQueued = 100_000;

export function make(host: Host) {
  const gate = Semaphore.makeUnsafe(1);
  const indexed = Deferred.makeUnsafe<void>();
  let live = createSearchIndex(initialCapacity);
  let complete = false;
  let pass = 0;
  let reportedUnreadable = 0;
  let running = false;
  let again = false;
  let building: { index: SearchIndex; queued: string[] } | undefined;

  const changed = Effect.fn("SearchIndex.changed")(function* (path: string) {
    if (building) {
      if (building.queued.length < maxQueued) building.queued.push(path);
      else again = true;
      if (building.index === live) return;
    }
    yield* gate.withPermit(
      Effect.uninterruptible(Effect.suspend(() => host.change(live, path))),
    );
  });

  const rebuild = Effect.fn("SearchIndex.rebuild")(function* () {
    // external: Startup exposes partial results. Later rebuilds replace the old tree only after replay.
    const fresh = complete
      ? createSearchIndex(Math.max(initialCapacity, live.size + 1))
      : live;
    const queued: string[] = [];
    building = { index: fresh, queued };
    const crawl = yield* host.crawl(fresh);
    host.unreadable(crawl.unreadableFolders);
    for (const path of queued) yield* host.change(fresh, path);
    live = fresh;
    complete = true;
    building = undefined;
    yield* Deferred.succeed(indexed, undefined);
  });

  const refresh = Effect.fn("SearchIndex.refresh")(function* () {
    do {
      again = false;
      const started = yield* Clock.currentTimeNanos;
      const reason = complete ? "reconcile" : "startup";
      let result: ReconcileReport | undefined;
      if (!complete || live.freedIds > Math.max(live.size, initialCapacity))
        yield* rebuild();
      else {
        result = yield* host.reconcile(live, gate, pass++);
        yield* gate.withPermit(
          check("compact search index", () => live.maybeCompact()),
        );
      }
      host.post({
        type: "indexed",
        reason,
        entries: live.size,
        elapsedMs: Math.round(
          Number((yield* Clock.currentTimeNanos) - started) / 1_000_000,
        ),
        longestPauseMs: result ? Math.round(result.longestSliceMs) : null,
      });
      if (result) {
        host.unreadable(result.unreadableFolders);
        if (result.unreadable && result.unreadable !== reportedUnreadable)
          host.post({
            type: "failed",
            message: `${result.unreadable} folders could not be read, so search and storage usage keep what was last seen in them. Check the permissions of the data root`,
          });
        reportedUnreadable = result.unreadable;
      }
    } while (again);
  });

  const rescan = Effect.suspend(() => {
    if (running) {
      again = true;
      return Effect.void;
    }
    running = true;
    return refresh().pipe(
      Effect.ensuring(
        Effect.sync(() => {
          // external: The initial crawl only adds entries. A retry must discard an interrupted partial tree.
          if (!complete) live = createSearchIndex(initialCapacity);
          building = undefined;
          running = false;
        }),
      ),
    );
  });

  const usage = Deferred.await(indexed).pipe(
    Effect.map(() => live.bytesAt("") ?? 0),
  );
  return {
    changed,
    rescan,
    usage,
    current: () => live,
    complete: () => complete,
  };
}
