import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FileWatcher from "./implementation/file-watcher";
import { getDataRoot } from "@nimbus/api/data-root";
import { publishFileEvent, subscribeFileEvents } from "@nimbus/api/file-events";
import {
  startContentIndex,
  notifyContentChange,
  requestContentRescan,
} from "./content-index-bridge";
import {
  startSearchIndex,
  notifySearchChange,
  requestSearchRescan,
  stopSearchIndex,
} from "./search-bridge";
import { FileWatchThread } from "./file-watch-thread";
import { reconcileIntervalMs } from "./search-protocol";
import type { FileWatchHandle } from "./watch.worker";

function watch() {
  const root = getDataRoot();
  const configuredDebounce = Number(
    process.env.NIMBUS_WATCH_DEBOUNCE_MS ?? "300",
  );
  const debounceMs =
    Number.isFinite(configuredDebounce) && configuredDebounce >= 0
      ? configuredDebounce
      : 300;
  // On a thread of its own: setting the watch up walks every folder (see FileWatchThread).
  return FileWatchThread.start({
    spawn: () =>
      new Worker(new URL("./file-watch.thread.ts", import.meta.url), {
        type: "module",
      }),
    root,
    debounceMs,
    emit: (event) => {
      publishFileEvent(event);
      notifySearchChange(event.path);
      notifyContentChange(event.path);
    },
    onLost: () => {
      console.warn(
        "Nimbus's file watcher missed changes. Search results and storage usage are being rebuilt from disk; files are unaffected.",
      );
      requestSearchRescan();
      requestContentRescan();
    },
    // Unreadable folders are checked again as often as the index is reconciled.
    recheckMs: reconcileIntervalMs(),
  });
}

function subscribe(handle: FileWatchHandle) {
  // Changes Nimbus makes itself are published as they happen. While the watcher is not
  // running, such as at the system's watch limit, they reach search this way instead of
  // waiting for the next reconciliation.
  return subscribeFileEvents((event) => {
    if (handle.watching()) return;
    notifySearchChange(event.path);
    notifyContentChange(event.path);
  });
}

export const fileWatcherLayer = FileWatcher.layer({
  startSearch: startSearchIndex,
  stopSearch: stopSearchIndex,
  startContent: startContentIndex,
  watch,
  subscribe,
});

let scope: Scope.Closeable | undefined;

export async function ensureFileWatcher() {
  if (scope) return;
  const owner = Scope.makeUnsafe();
  await Effect.runPromise(
    Layer.buildWithScope(fileWatcherLayer, owner).pipe(
      Effect.onError((cause) => Scope.close(owner, Exit.failCause(cause))),
    ),
  );
  scope = owner;
}

export async function stopFileWatcher() {
  const owner = scope;
  scope = undefined;
  if (owner) await Effect.runPromise(Scope.close(owner, Exit.void));
}
