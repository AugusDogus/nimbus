import * as Stream from "effect/Stream";
import * as NodeEvents from "node:events";
import type { FileEvent, QueuedFileEvent } from "./contracts/file-events";
import {
  fromWatcher,
  type FileEventListener,
} from "./implementation/file-event-stream";

export type {
  FileEvent,
  FileDelta,
  FileUpdate,
  QueuedFileEvent,
} from "./contracts/file-events";

const fileEvents = new NodeEvents.EventEmitter();
fileEvents.setMaxListeners(0);

export const publishFileEvent = (event: FileEvent) => {
  fileEvents.emit("file-change", event);
};

export const subscribeFileEvents = (listener: FileEventListener) => {
  fileEvents.on("file-change", listener);
  return () => {
    fileEvents.off("file-change", listener);
  };
};

export const maxQueuedFileEvents = 10_000;

export const fileEventStream = (
  signal: AbortSignal,
  maxQueued = maxQueuedFileEvents,
) => fromWatcher(subscribeFileEvents, signal, maxQueued);

export async function* iterateFileEvents(
  signal: AbortSignal,
  maxQueued = maxQueuedFileEvents,
): AsyncGenerator<QueuedFileEvent> {
  yield* Stream.toAsyncIterable(fileEventStream(signal, maxQueued));
}
