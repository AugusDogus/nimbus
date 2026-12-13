import type { DriveFailure } from "@nimbus/api/drive-runtime";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import { subscribeFileEvents } from "@nimbus/api/file-events";
import { ServerRun } from "@nimbus/api/server-run";
import { sessions } from "@/lib/auth";
import { db } from "../db";
import { reconcileIntervalMs } from "../search-protocol";
import { driveStore } from "../services";
import { EventLoopStalls } from "../event-loop-stalls";
import { LibraryCatalog } from "./library-catalog";
import { PairingOrigin, type LibraryContext } from "./library-context";

/** The library API's dependencies from the environment. */
export function libraryRuntime(): LibraryContext {
  return {
    db,
    drive: driveStore,
    origin: PairingOrigin.read(),
    secret: process.env.BETTER_AUTH_SECRET ?? "",
    now: Date.now,
    run: () => ServerRun.current().id,
    getSession: async (headers) => {
      const session = await sessions.get(headers);
      return session
        ? {
            userId: session.user.id,
            sessionId: session.session.id,
            impersonatedBy: session.session.impersonatedBy ?? null,
          }
        : null;
    },
  };
}

const logFailure = (error: unknown) =>
  console.error(
    `Nimbus could not reconcile the library catalogs: ${error instanceof Error ? error.name : typeof error}. Paired devices see changes at their next library request.`,
  );

/**
 * Keep library catalogs in step with the drive: reconcile them now, again whenever the file
 * watcher reports a change inside one, and on the search index's reconcile interval. Returns
 * what stops it, for a server that hands the catalogs over to a newer one.
 */
export const watchLibraryCatalogsEffect = Effect.fn("LibraryCatalog.watch")(
  function* () {
    const ctx = libraryRuntime();
    const changed = yield* Queue.dropping<void>(1);
    const scan = EventLoopStalls.trackEffect(
      "library catalog scan",
      LibraryCatalog.all(ctx),
    );
    const update = EventLoopStalls.trackEffect(
      "library catalog update",
      LibraryCatalog.dirty(ctx),
    );
    const onFailure = Effect.catch((failure: DriveFailure) =>
      Effect.sync(() => logFailure(failure.cause)),
    );
    yield* scan.pipe(
      onFailure,
      Effect.repeat(Schedule.fixed(reconcileIntervalMs())),
      Effect.forkScoped,
    );
    yield* Queue.take(changed).pipe(
      Effect.andThen(Effect.sleep(LibraryCatalog.settleMs)),
      Effect.andThen(Queue.clear(changed)),
      Effect.andThen(update.pipe(onFailure)),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        subscribeFileEvents((event) => {
          if (LibraryCatalog.invalidate(event.path))
            Queue.offerUnsafe(changed, undefined);
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
  },
);

export function watchLibraryCatalogs() {
  const fiber = Effect.runFork(
    watchLibraryCatalogsEffect().pipe(
      Effect.andThen(Effect.never),
      Effect.scoped,
    ),
  );
  return () => {
    void Effect.runPromise(Fiber.interrupt(fiber));
  };
}
