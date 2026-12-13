import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import type { BackupFile, BackupOptions } from "../backup";

type Step<A> = Effect.Effect<A, DriveFailure>;

export class Backups extends Context.Service<
  Backups,
  {
    readonly prepare: Step<void>;
    readonly lock: Step<null | Step<void>>;
    readonly names: Step<readonly string[]>;
    readonly list: Step<readonly BackupFile[]>;
    readonly name: (now: number, seq: number) => string;
    readonly remove: (name: string) => Step<void>;
    readonly snapshot: (name: string) => Step<void>;
    readonly publish: (partial: string, name: string) => Step<void>;
    readonly details: (name: string) => Step<BackupFile>;
    readonly invalidRetention: (keep: number) => DriveFailure;
    readonly busy: DriveFailure;
  }
>()("@nimbus/web/server/implementation/backups") {}

const createHeld = Effect.fn("Backups.createHeld")(function* (
  keep: number,
  now: number,
) {
  const host = yield* Backups;
  const taken = new Set(yield* host.names);
  let name = host.name(now, 1);
  for (let seq = 2; taken.has(name); seq++) name = host.name(now, seq);
  for (const leftover of taken)
    if (leftover.endsWith(".sqlite.partial")) yield* host.remove(leftover);
  const partial = `${name}.partial`;
  yield* Effect.acquireUseRelease(
    Effect.succeed(partial),
    (file) =>
      host.snapshot(file).pipe(Effect.andThen(host.publish(file, name))),
    host.remove,
  );
  for (const old of (yield* host.list).slice(keep))
    yield* host.remove(old.name);
  return yield* host.details(name);
});

export const lockWaitMs = 30 * 60 * 1000;

export const create = Effect.fn("Backups.create")(function* (
  keep: number,
  at?: number,
) {
  const host = yield* Backups;
  if (!Number.isInteger(keep) || keep < 1)
    return yield* host.invalidRetention(keep);
  const now = at ?? (yield* Clock.currentTimeMillis);
  yield* host.prepare;
  const deadline = (yield* Clock.currentTimeMillis) + lockWaitMs;
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      for (;;) {
        const release = yield* host.lock;
        if (release)
          return yield* Effect.acquireUseRelease(
            Effect.succeed(release),
            () => createHeld(keep, now),
            (unlock) => unlock,
          );
        if ((yield* Clock.currentTimeMillis) > deadline)
          return yield* host.busy;
        yield* restore(Effect.sleep(250));
      }
    }),
  );
});

export function scheduler(
  options: () => Omit<BackupOptions, "now">,
  intervalMs: number,
  start: (options: BackupOptions) => Step<BackupFile>,
  list: (directory: string) => Step<readonly BackupFile[]>,
) {
  let running: Deferred.Deferred<BackupFile, DriveFailure> | undefined;
  const read = check("read backup settings", options);
  const run = Effect.fn("Backups.run")(function* () {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (running) return restore(Deferred.await(running));
        const pending = Deferred.makeUnsafe<BackupFile, DriveFailure>();
        running = pending;
        return read.pipe(
          Effect.flatMap(start),
          restore,
          Effect.onExit((exit) => {
            running = undefined;
            return Deferred.done(pending, exit);
          }),
        );
      }),
    );
  });
  const runIfDue = Effect.fn("Backups.runIfDue")(function* (at?: number) {
    const now = at ?? (yield* Clock.currentTimeMillis);
    const [latest] = yield* list((yield* read).directory);
    if (latest && now - latest.createdAt < intervalMs) return null;
    return yield* run();
  });
  return { run, runIfDue };
}
