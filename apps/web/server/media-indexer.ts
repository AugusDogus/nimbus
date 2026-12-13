import type { Stats } from "node:fs";
import path from "node:path";
import { DriveFile } from "@nimbus/api/drive-file";
import { isApiError } from "@nimbus/api/safe-path";
import { FileKind } from "@/lib/file-kind";
import { FileDetails } from "./file-details";
import { FileVersion } from "./file-version";
import { MediaCache } from "./media-cache";

/** One job at a time in the content worker. A busy server pauses this along with search indexing. */
function start(root: string, directory: string) {
  const store = MediaCache.open(directory);
  try {
    return run(root, store);
  } catch (error) {
    store.close();
    throw error;
  }
}

function run(root: string, store: MediaCache) {
  const { db } = store;
  // A temporary queue keeps a large library off the JS heap. Only the crawler supplies names.
  db.run(
    "CREATE TEMP TABLE pending (path TEXT PRIMARY KEY, priority INTEGER NOT NULL)",
  );
  db.run("CREATE INDEX temp.by_priority ON pending(priority)");
  db.run(
    "CREATE TEMP TABLE missing (path TEXT PRIMARY KEY, version TEXT NOT NULL)",
  );
  const enqueue = db.query(`INSERT INTO pending VALUES (?, ?)
    ON CONFLICT(path) DO UPDATE SET priority = min(priority, excluded.priority)`);
  const next = db.query<{ path: string }, []>(
    "SELECT path FROM pending ORDER BY priority, rowid LIMIT 1",
  );
  const dequeue = db.query("DELETE FROM pending WHERE path=?");
  const found = db.query("DELETE FROM missing WHERE path=?");
  const cached = db.query("SELECT 1 FROM media WHERE path=? AND version=?");
  const subtree = "path=? OR (path>=? AND path<?)";
  const forget = db.query(`DELETE FROM media WHERE ${subtree}`);
  const cancel = db.query(`DELETE FROM pending WHERE ${subtree}`);
  const controller = new AbortController();
  let pausedUntil = 0;
  let running: Promise<void> | undefined;
  let timer: Timer | undefined;
  let warned = false;
  function failed(error: unknown) {
    if (warned || controller.signal.aborted) return;
    warned = true;
    console.warn(
      "Nimbus could not prepare some media details. Previews can still read them directly. The next scan will retry.",
      error,
    );
  }

  async function prepare(relative: string) {
    const file = await DriveFile.openFile(path.join(root, relative), root);
    try {
      const version = FileVersion.of(file.stats);
      if (controller.signal.aborted || cached.get(relative, version)) return;
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(15_000),
      ]);
      const { details } = await FileDetails.read(relative, file, signal);
      if (
        !signal.aborted &&
        details.kind !== "none" &&
        FileVersion.of(await file.handle.stat()) === version
      )
        store.put(relative, version, details);
    } finally {
      await file.handle.close();
    }
  }

  // At most four starts per second, with a break after every file. Idle workers have no timer.
  function schedule() {
    if (timer || running || controller.signal.aborted) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        if (Date.now() < pausedUntil) return schedule();
        try {
          const item = next.get();
          if (!item) return;
          dequeue.run(item.path);
          running = prepare(item.path)
            .catch((error: unknown) => {
              if (
                !isApiError(error, "NOT_FOUND") &&
                !isApiError(error, "FORBIDDEN") &&
                !isApiError(error, "BAD_REQUEST")
              )
                failed(error);
            })
            .finally(() => {
              running = undefined;
              schedule();
            });
        } catch (error) {
          failed(error);
        }
      },
      Math.max(250, pausedUntil - Date.now()),
    );
  }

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
        kind !== "pdf"
      )
        return;
      try {
        found.run(relative);
        if (cached.get(relative, FileVersion.of(stats))) return;
        enqueue.run(relative, live ? 0 : kind === "audio" ? 1 : 2);
        schedule();
      } catch (error) {
        failed(error);
      }
    },
    remove(relative: string) {
      // Under SQLite's binary ordering, the prefix "folder/" ends just before "folder0".
      try {
        cancel.run(relative, relative + "/", relative + "0");
        forget.run(relative, relative + "/", relative + "0");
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
    pause(ms: number) {
      pausedUntil = Math.max(pausedUntil, Date.now() + ms);
    },
    async stop() {
      if (timer) clearTimeout(timer);
      controller.abort();
      await running;
      FileDetails.closeDecoders();
      store.close();
    },
  };
}

export type MediaIndexer = ReturnType<typeof start>;
export const MediaIndexer = { start } as const;
