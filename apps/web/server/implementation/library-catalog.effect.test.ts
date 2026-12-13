import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { requestClock } from "../testing/request-clock";
import { CatalogStore, makeCatalog } from "./library-catalog";

const target = { folders: ["books"] };
const scanned = {
  kind: "ok" as const,
  files: [],
  folders: new Map<string, string[]>(),
  read: new Set<string>(),
  unlisted: new Set<string>(),
};

function fixture(overrides: Partial<CatalogStore["Service"]> = {}) {
  const catalog = makeCatalog();
  const commits: string[] = [];
  const service: CatalogStore["Service"] = {
    now: () => 0,
    interval: () => 100,
    all: () => Effect.succeed([{ id: "l" }]),
    target: () => Effect.succeed(target),
    scan: () => Effect.succeed(scanned),
    current: () => Effect.succeed([]),
    reconcile: (id) =>
      Effect.sync(() => {
        commits.push(id);
        return [];
      }),
    ...overrides,
  };
  const read = catalog
    .items("l", target)
    .pipe(Effect.provideService(CatalogStore, service));
  return { read, commits, catalog };
}

it.effect(
  "discard a scan when the owner withdrew the folder before commit",
  () =>
    Effect.gen(function* () {
      const { read, commits } = fixture({
        target: () => Effect.succeed({ folders: [] }),
      });
      expect(yield* read).toEqual({ kind: "ok", items: [] });
      expect(commits).toEqual([]);
    }),
);

it.effect("a failed scan leaves no flight or cached answer", () =>
  Effect.gen(function* () {
    const offline = new DriveFailure({ operation: "scan", cause: "offline" });
    let failed = true;
    const { read, commits } = fixture({
      scan: () => (failed ? offline : Effect.succeed(scanned)),
    });
    expect(yield* Effect.flip(read)).toBe(offline);
    failed = false;
    yield* read;
    expect(commits).toEqual(["l"]);
  }),
);

it.effect(
  "a watcher change during a shared scan invalidates the next read",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const release = yield* Deferred.make<void>();
      const { read, catalog, commits } = fixture({
        scan: () =>
          Effect.sync(clock.dispatched).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(scanned),
          ),
      });
      const first = yield* clock.fork(read);
      const next = yield* clock.fork(
        Effect.andThen(Effect.sync(clock.dispatched), read),
      );
      expect(catalog.invalidate((key) => key === "books")).toBe(true);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(next);
      expect(commits).toEqual(["l"]);
      yield* read;
      yield* read;
      expect(commits).toEqual(["l", "l"]);
    }),
);
