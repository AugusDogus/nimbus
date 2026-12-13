import { requestClock } from "../testing/request-clock";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { Backups, create, scheduler } from "./backups";

const failure = new DriveFailure({ operation: "publish", cause: "disk full" });
const file = { name: "new.sqlite", size: 512, createdAt: 50 };

it.effect(
  "manual and scheduled backups share a failure and release the slot for retry",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const gate = yield* Latch.make();
      let starts = 0;
      const jobs = scheduler(
        () => ({ databaseUrl: "file:db", directory: "backups", keep: 1 }),
        100,
        () =>
          Effect.suspend(() => {
            clock.dispatched();
            starts++;
            return starts === 1
              ? Effect.andThen(gate.await, failure)
              : Effect.succeed(file);
          }),
        () => Effect.as(Effect.sync(clock.dispatched), []),
      );
      const manual = yield* clock.fork(Effect.flip(jobs.run()));
      const daily = yield* clock.fork(Effect.flip(jobs.runIfDue(200)));
      yield* gate.open;
      expect(yield* Fiber.join(manual)).toBe(failure);
      expect(yield* Fiber.join(daily)).toBe(failure);
      expect(starts).toBe(1);
      expect(yield* jobs.run()).toEqual(file);
      expect(starts).toBe(2);
    }),
);

function fixture() {
  const events: string[] = [];
  const event = (name: string) =>
    Effect.sync(() => {
      events.push(name);
    });
  const host: Backups["Service"] = {
    prepare: event("prepare"),
    lock: Effect.as(event("lock"), event("release")),
    names: Effect.succeed([]),
    list: Effect.as(event("prune"), []),
    name: () => file.name,
    remove: (name) => event("remove " + name),
    snapshot: (name) => event("write " + name),
    publish: () => failure,
    details: () => Effect.succeed(file),
    invalidRetention: () => failure,
    busy: failure,
  };
  return { host, events };
}

it.effect(
  "cleans partial files before unlocking and skips retention when publication fails",
  () =>
    Effect.gen(function* () {
      const { host, events } = fixture();
      const error = yield* create(1).pipe(
        Effect.provideService(Backups, host),
        Effect.flip,
      );
      expect(error).toBe(failure);
      expect(events).toEqual([
        "prepare",
        "lock",
        "write new.sqlite.partial",
        "remove new.sqlite.partial",
        "release",
      ]);
    }),
);

it.effect(
  "cancels a waiting backup without removing another process's partial file",
  () =>
    Effect.gen(function* () {
      const { host, events } = fixture();
      const clock = requestClock();
      const waiting = yield* create(1).pipe(
        Effect.provideService(Backups, {
          ...host,
          lock: host.lock.pipe(
            Effect.andThen(Effect.sync(clock.dispatched)),
            Effect.as(null),
          ),
        }),
        clock.fork,
      );
      yield* Fiber.interrupt(waiting);
      expect(events).toEqual(["prepare", "lock"]);
    }),
);
