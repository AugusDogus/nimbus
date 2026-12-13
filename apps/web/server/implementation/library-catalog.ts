import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import type { CatalogTarget, LibraryItem } from "../libraries/library-access";
import type { CatalogScan } from "../libraries/library-catalog";

type Read<A> = Effect.Effect<A, DriveFailure>;
type Complete = Extract<CatalogScan, { kind: "ok" }>;

export class CatalogStore extends Context.Service<
  CatalogStore,
  {
    readonly now: () => number;
    readonly interval: () => number;
    readonly all: () => Read<readonly { id: string }[]>;
    readonly target: (id: string) => Read<CatalogTarget>;
    readonly scan: (folders: readonly string[]) => Read<CatalogScan>;
    readonly current: (id: string) => Read<LibraryItem[]>;
    readonly reconcile: (id: string, scan: Complete) => Read<LibraryItem[]>;
  }
>()("@nimbus/web/server/implementation/library-catalog/CatalogStore") {}

type Cached = {
  folders: string;
  scannedAt: number;
  dirty: boolean;
  result: { kind: "ok"; items: LibraryItem[] } | Exclude<CatalogScan, Complete>;
};

type Scan = {
  readonly ready: Deferred.Deferred<Cached, DriveFailure>;
  dirty: boolean;
};

const keyOf = (target: CatalogTarget) => target.folders.join("\0");

export function makeCatalog() {
  const cache = new Map<string, Cached>();
  const scanning = new Map<string, Map<string, Scan>>();

  const read = Effect.fn("LibraryCatalog.read")(function* (
    store: CatalogStore["Service"],
    id: string,
    target: CatalogTarget,
    flight: Scan,
  ) {
    const key = keyOf(target);
    const scanned = yield* store.scan(target.folders);
    if (scanned.kind === "ok" && keyOf(yield* store.target(id)) !== key) {
      const items = yield* store.current(id);
      return {
        folders: key,
        scannedAt: store.now(),
        dirty: true,
        result: { kind: "ok" as const, items },
      };
    }
    const scannedAt = store.now();
    const result =
      scanned.kind === "ok"
        ? { kind: "ok" as const, items: yield* store.reconcile(id, scanned) }
        : scanned;
    const entry = { folders: key, scannedAt, dirty: flight.dirty, result };
    cache.set(id, entry);
    return entry;
  });

  const refresh = Effect.fn("LibraryCatalog.refresh")(function* (
    id: string,
    target: CatalogTarget,
  ) {
    const store = yield* CatalogStore;
    const key = keyOf(target);
    const flights = scanning.get(id) ?? new Map<string, Scan>();
    const running = flights.get(key);
    if (running) return yield* Deferred.await(running.ready);
    const flight: Scan = { ready: Deferred.makeUnsafe(), dirty: false };
    flights.set(key, flight);
    scanning.set(id, flights);
    return yield* read(store, id, target, flight).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          flights.delete(key);
          if (!flights.size) scanning.delete(id);
          Deferred.doneUnsafe(flight.ready, exit);
        }),
      ),
    );
  }, Effect.uninterruptible);

  const items = Effect.fn("LibraryCatalog.items")(function* (
    id: string,
    target: CatalogTarget,
  ) {
    const store = yield* CatalogStore;
    const cached = cache.get(id);
    if (
      cached &&
      !cached.dirty &&
      cached.folders === keyOf(target) &&
      store.now() - cached.scannedAt < store.interval()
    )
      return cached.result;
    return (yield* refresh(id, target)).result;
  });

  const refreshLibrary = Effect.fn("LibraryCatalog.refreshLibrary")(function* (
    id: string,
  ) {
    const store = yield* CatalogStore;
    return yield* refresh(id, yield* store.target(id));
  });

  const reconcileAll = Effect.fn("LibraryCatalog.reconcileAll")(function* () {
    const store = yield* CatalogStore;
    for (const { id } of yield* store.all()) yield* refreshLibrary(id);
  });

  const reconcileDirty = Effect.fn("LibraryCatalog.reconcileDirty")(
    function* () {
      for (const [id, entry] of cache)
        if (entry.dirty) yield* refreshLibrary(id);
    },
  );

  function invalidate(touches: (folders: string) => boolean) {
    let marked = false;
    for (const id of new Set([...cache.keys(), ...scanning.keys()])) {
      const entry = cache.get(id);
      const flights = scanning.get(id);
      if (
        !(entry && touches(entry.folders)) &&
        ![...(flights?.keys() ?? [])].some(touches)
      )
        continue;
      if (entry) entry.dirty = true;
      if (flights) for (const flight of flights.values()) flight.dirty = true;
      marked = true;
    }
    return marked;
  }

  const whenIdle = Effect.fn("LibraryCatalog.whenIdle")(function* () {
    const pending = [...scanning.values()].flatMap((flights) => [
      ...flights.values(),
    ]);
    for (const flight of pending) yield* Deferred.await(flight.ready);
  });

  return {
    items,
    refreshLibrary,
    reconcileAll,
    reconcileDirty,
    whenIdle,
    invalidate,
    forget: (id: string) => cache.delete(id),
    reset: () => cache.clear(),
  };
}
