import { expect, it } from "@effect/vitest";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";
import * as Reconciliation from "./search-reconciliation";

const report = {
  unreadable: 0,
  unreadableFolders: [],
  folders: 1,
  listed: 1,
  longestSliceMs: 1,
};

it.effect(
  "replays changes before releasing usage requests and combines rescans during startup",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const proceed = yield* Deferred.make<void>();
      const events: string[] = [];
      const index = Reconciliation.make({
        crawl: () =>
          Effect.sync(clock.dispatched).pipe(
            Effect.andThen(Deferred.await(proceed)),
            Effect.as({ unreadableFolders: [] }),
          ),
        change: (tree, path) =>
          Effect.sync(() => {
            events.push(path);
            tree.add(path, "file", 5);
          }),
        reconcile: () => Effect.succeed(report),
        post: (message) => events.push(message.type),
        unreadable: () => {},
      });
      const startup = yield* clock.fork(index.rescan);
      const usage = yield* clock.fork(
        Effect.andThen(Effect.sync(clock.dispatched), index.usage),
      );
      yield* index.changed("notes.txt");
      yield* index.rescan;
      yield* index.rescan;
      expect(events).toEqual([]);
      expect(index.complete()).toBe(false);
      expect(usage.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(startup);
      expect(yield* Fiber.join(usage)).toBe(5);
      expect(events).toEqual(["notes.txt", "indexed", "indexed"]);
      expect(index.complete()).toBe(true);
    }),
);

it.effect(
  "releases the folder gate on failure and serializes a waiting watcher change",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const finish = yield* Deferred.make<void>();
      const failed = new DriveFailure({
        operation: "list folder",
        cause: "offline",
      });
      const events: string[] = [];
      const index = Reconciliation.make({
        crawl: () => Effect.succeed({ unreadableFolders: [] }),
        reconcile: (_, gate, pass) =>
          gate.withPermit(
            pass === 0
              ? Effect.sync(clock.dispatched).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.andThen(failed),
                )
              : Effect.succeed(report),
          ),
        change: (_, path) =>
          Effect.sync(() => {
            events.push(path);
          }),
        post: (message) => events.push(message.type),
        unreadable: () => {},
      });
      yield* index.rescan;
      const pass = yield* clock.fork(Effect.flip(index.rescan));
      const change = yield* clock.fork(
        Effect.andThen(Effect.sync(clock.dispatched), index.changed("new.txt")),
      );
      expect(events).toEqual(["indexed"]);
      yield* Deferred.succeed(finish, undefined);
      expect(yield* Fiber.join(pass)).toBe(failed);
      yield* Fiber.join(change);
      yield* index.rescan;
      expect(events).toEqual(["indexed", "new.txt", "indexed"]);
    }),
);

it.effect("allows a new pass after an interrupted crawl", () =>
  Effect.gen(function* () {
    const clock = requestClock();
    let calls = 0;
    const index = Reconciliation.make({
      crawl: (tree) =>
        calls++ === 0
          ? Effect.andThen(
              Effect.sync(() => {
                tree.add("removed.txt", "file", 7);
                clock.dispatched();
              }),
              Effect.never,
            )
          : Effect.succeed({ unreadableFolders: [] }),
      reconcile: () => Effect.succeed(report),
      change: () => Effect.void,
      post: () => {},
      unreadable: () => {},
    });
    const first = yield* clock.fork(index.rescan);
    yield* Fiber.interrupt(first);
    expect(index.complete()).toBe(false);
    yield* index.rescan;
    expect(index.complete()).toBe(true);
    expect(calls).toBe(2);
    expect(yield* index.usage).toBe(0);
  }),
);
