import type { Stats } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { check } from "@nimbus/api/drive-runtime";
import * as MediaIndex from "./implementation/media-indexer";
import { withFile, unchanged } from "./implementation/media-file";
import { MediaCacheFailure } from "./contracts/media";
import { isApiError } from "@nimbus/api/safe-path";
import { FileKind } from "@/lib/file-kind";
import { FileDetails, FileDetailsEffects } from "./file-details";
import { FileVersion } from "./file-version";
import { MediaCache } from "./media-cache";

/** One job at a time in the content worker. A busy server pauses this along with search indexing. */
const make = Effect.fn("MediaIndexer.make")(function* (
  root: string,
  directory: string,
) {
  const { store, queries } = yield* Effect.acquireRelease(
    Effect.try({
      try: () => open(directory),
      catch: (cause) => new MediaCacheFailure({ cause }),
    }),
    (resource) => Effect.sync(resource.store.close),
  );
  yield* Effect.addFinalizer(() => Effect.sync(FileDetails.closeDecoders));
  const { db } = store;
  const {
    enqueue,
    next,
    dequeue,
    found,
    cancel,
    forget,
    unreadable,
    markUnreadable,
    forgetUnreadable,
  } = queries;
  let warned = false;
  function failed(error: unknown) {
    if (
      warned ||
      isApiError(error, "NOT_FOUND") ||
      isApiError(error, "FORBIDDEN") ||
      isApiError(error, "BAD_REQUEST")
    )
      return;
    warned = true;
    console.warn(
      "Nimbus could not prepare some media details. Previews can still read them directly. The next scan will retry.",
      error,
    );
  }

  const prepare = Effect.fn("MediaIndexer.prepare")(function* (
    relative: string,
    stopped: AbortSignal,
  ) {
    yield* withFile(
      path.join(root, relative),
      (file) =>
        Effect.gen(function* () {
          const version = FileVersion.of(file.stats);
          if (
            stopped.aborted ||
            (yield* check("look up media cache", () =>
              store.has(relative, version),
            ))
          )
            return;
          const signal = AbortSignal.any([
            stopped,
            AbortSignal.timeout(15_000),
          ]);
          const read = yield* FileDetailsEffects.attempt(
            relative,
            file,
            signal,
          );
          if (signal.aborted || !(yield* unchanged(file))) return;
          yield* check("cache media details", () => {
            if (read === "unreadable") markUnreadable.run(relative, version);
            else store.put(relative, version, read.details);
          });
        }),
      root,
    );
  });
  const { wake, pause } = yield* MediaIndex.start(
    () => {
      const item = next.get();
      if (item) dequeue.run(item.path);
      return item?.path;
    },
    prepare,
    failed,
  );

  return {
    begin() {
      try {
        db.run("DELETE FROM missing");
        db.run("INSERT INTO missing SELECT path,version FROM media");
      } catch (error) {
        failed(error);
      }
    },
    discover(relative: string, stats: Stats, live: boolean) {
      const kind = FileKind.of(relative).type;
      if (
        kind !== "audio" &&
        kind !== "video" &&
        kind !== "image" &&
        kind !== "pdf" &&
        kind !== "book"
      )
        return;
      try {
        found.run(relative);
        const version = FileVersion.of(stats);
        if (store.has(relative, version) || unreadable.get(relative, version))
          return;
        enqueue.run(relative, live ? 0 : kind === "audio" ? 1 : 2);
        wake();
      } catch (error) {
        failed(error);
      }
    },
    remove(relative: string) {
      // Under SQLite's binary ordering, the prefix "folder/" ends just before "folder0".
      try {
        cancel.run(relative, relative + "/", relative + "0");
        forget.run(relative, relative + "/", relative + "0");
        forgetUnreadable.run(relative, relative + "/", relative + "0");
      } catch (error) {
        failed(error);
      }
    },
    finish() {
      try {
        // Keep versions written by a preview since the scan began.
        db.run(
          "DELETE FROM media WHERE (path,version) IN (SELECT path,version FROM missing)",
        );
        db.run("DELETE FROM missing");
      } catch (error) {
        failed(error);
      }
    },
    pause,
  };
});

function open(directory: string) {
  const store = MediaCache.open(directory);
  try {
    return { store, queries: statements(store) };
  } catch (error) {
    store.close();
    throw error;
  }
}

function statements(store: MediaCache) {
  const { db } = store;
  // A temporary queue keeps a large library off the JS heap. Only the crawler supplies names.
  db.run(
    "CREATE TEMP TABLE pending (path TEXT PRIMARY KEY, priority INTEGER NOT NULL)",
  );
  db.run("CREATE INDEX temp.by_priority ON pending(priority)");
  db.run(
    "CREATE TEMP TABLE missing (path TEXT PRIMARY KEY, version TEXT NOT NULL)",
  );
  // Versions no reader can read, so later crawls leave them alone. Each start tries them again.
  db.run(
    "CREATE TEMP TABLE unreadable (path TEXT PRIMARY KEY, version TEXT NOT NULL)",
  );
  const enqueue = db.query(`INSERT INTO pending VALUES (?, ?)
    ON CONFLICT(path) DO UPDATE SET priority = min(priority, excluded.priority)`);
  const next = db.query<{ path: string }, []>(
    "SELECT path FROM pending ORDER BY priority, rowid LIMIT 1",
  );
  const dequeue = db.query("DELETE FROM pending WHERE path=?");
  const found = db.query("DELETE FROM missing WHERE path=?");
  const subtree = "path=? OR (path>=? AND path<?)";
  const forget = db.query(`DELETE FROM media WHERE ${subtree}`);
  const cancel = db.query(`DELETE FROM pending WHERE ${subtree}`);
  const unreadable = db.query(
    "SELECT 1 FROM unreadable WHERE path=? AND version=?",
  );
  const markUnreadable = db.query(
    "INSERT OR REPLACE INTO unreadable VALUES (?, ?)",
  );
  const forgetUnreadable = db.query(`DELETE FROM unreadable WHERE ${subtree}`);
  return {
    enqueue,
    next,
    dequeue,
    found,
    cancel,
    forget,
    unreadable,
    markUnreadable,
    forgetUnreadable,
  };
}

export type MediaIndexer = Effect.Success<ReturnType<typeof make>>;
export const MediaIndexer = { make } as const;
