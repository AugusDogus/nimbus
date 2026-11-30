import { read } from "node:fs";
import { promisify } from "node:util";

const readAt = promisify(read);

/**
 * SHA-256 of open files, on a thread of its own. Hashing a large file is a second or more of
 * CPU, which on the server's thread would hold up every request and stream for as long. The
 * server opens and checks the file and passes its descriptor, which every thread of the process
 * shares; this thread reads and hashes it and answers with the digest.
 */
export type FileHashInbound =
  | { type: "hash"; id: number; fd: number }
  | { type: "cancel"; id: number };

export type FileHashOutbound =
  | { type: "hashed"; id: number; sha256: string }
  /** Stopped after a cancel, and no longer reading the descriptor. */
  | { type: "stopped"; id: number }
  | { type: "failed"; id: number; message: string };

/** The thread's side of the channel: a worker's `self`, or a fake in tests. */
export type FileHashScope = {
  postMessage(message: FileHashOutbound): void;
  onmessage: ((event: MessageEvent<FileHashInbound>) => void) | null;
};

/** What the server needs from the thread: a Bun Worker. */
export type FileHashPort = {
  postMessage(message: FileHashInbound): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<FileHashOutbound>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
};

/** Read this much at a time; a cancel takes effect between reads. */
const chunkBytes = 1024 * 1024;

type Waiting = {
  resolve: (sha256: string) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal;
};

export const FileHashThread = {
  /** Hash descriptors inside the thread, as `scope` asks. */
  serve(scope: FileHashScope) {
    const cancelled = new Set<number>();
    const hash = async (id: number, fd: number) => {
      const hasher = new Bun.CryptoHasher("sha256");
      const buffer = new Uint8Array(chunkBytes);
      try {
        for (let position = 0; ;) {
          if (cancelled.delete(id)) {
            scope.postMessage({ type: "stopped", id });
            return;
          }
          const { bytesRead } = await readAt(
            fd,
            buffer,
            0,
            chunkBytes,
            position,
          );
          if (bytesRead === 0) break;
          hasher.update(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
        cancelled.delete(id);
        scope.postMessage({ type: "hashed", id, sha256: hasher.digest("hex") });
      } catch (error) {
        cancelled.delete(id);
        scope.postMessage({
          type: "failed",
          id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };
    scope.onmessage = (event) => {
      const message = event.data;
      if (message.type === "cancel") cancelled.add(message.id);
      else void hash(message.id, message.fd);
    };
  },

  /**
   * Hash on the thread `spawn` starts, once the first file is hashed; `spawn` starts it so that
   * it does not keep the process alive. `hash` settles once the thread has finished with the descriptor, so the
   * caller may close it then: with the digest, or with the signal's reason once it aborts. If the
   * thread dies, every hash in progress fails and the next one starts a new thread.
   */
  start(spawn: () => FileHashPort) {
    let port: FileHashPort | null = null;
    let nextId = 1;
    const waiting = new Map<number, Waiting>();

    const connect = () => {
      if (port) return port;
      const started = spawn();
      started.onmessage = (event) => {
        const message = event.data;
        const waiter = waiting.get(message.id);
        if (!waiter) return;
        waiting.delete(message.id);
        switch (message.type) {
          case "hashed":
            waiter.resolve(message.sha256);
            return;
          case "stopped":
            waiter.reject(waiter.signal.reason);
            return;
          case "failed":
            waiter.reject(
              new Error(
                `Nimbus could not read the file to compute its checksum: ${message.message}. The file was not changed.`,
              ),
            );
            return;
        }
      };
      started.onerror = (event) => {
        started.terminate();
        port = null;
        const failed = [...waiting.values()];
        waiting.clear();
        for (const waiter of failed)
          waiter.reject(
            new Error(
              `Nimbus's checksum thread stopped unexpectedly (${event.message}). No file was changed; ask for the checksum again.`,
            ),
          );
      };
      port = started;
      return started;
    };

    return {
      hash(fd: number, signal: AbortSignal) {
        signal.throwIfAborted();
        const thread = connect();
        const id = nextId++;
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        const cancel = () => thread.postMessage({ type: "cancel", id });
        signal.addEventListener("abort", cancel, { once: true });
        waiting.set(id, { resolve, reject, signal });
        thread.postMessage({ type: "hash", id, fd });
        return promise.finally(() =>
          signal.removeEventListener("abort", cancel),
        );
      },
    };
  },
} as const;
