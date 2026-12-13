import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Loop from "./implementation/content-index-loop";
import path from "node:path";
import { setInterval, setTimeout } from "node:timers";
import { getDataRoot } from "@nimbus/api/data-root";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "./content-index-protocol";
import { getConfigRoot } from "./storage-paths";

/** What the bridge needs from the indexer worker: a Bun Worker, or a fake in tests. */
export type ContentIndexPort = {
  postMessage(message: ContentIndexInbound): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<ContentIndexOutbound>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
};

type Timer = { unref?: () => unknown; [Symbol.dispose]: () => void };

export type ContentIndexBridgeOptions = {
  spawn: () => ContentIndexPort;
  root: () => string;
  database: () => string;
  /** The vector store's database file, for search by meaning. */
  vectors: () => string;
  /** Wait after the server starts before indexing, so startup has the disk to itself. */
  delayMs?: number;
  /** How soon a worker that failed is started again. */
  restartMs?: number;
  /**
   * The server's event loop is checked every `intervalMs`; a tick later than `thresholdMs`
   * pauses indexing for `pauseMs`, so a busy server never shares the disk with it.
   */
  lag?: { intervalMs: number; thresholdMs: number; pauseMs: number };
  log?: { info: (line: string) => void; error: (line: string) => void };
  /** Timers, replaceable in tests. */
  setTimeout?: (run: () => void, ms: number) => Timer;
  setInterval?: (run: () => void, ms: number) => Timer;
  now?: () => number;
};

/**
 * The content indexer's worker, seen from the server: started a while after startup, told of
 * watcher events and of Nimbus's own moves, paused while the server's event loop runs late, and
 * started again if it fails. Events before it starts are covered by its first crawl.
 */
export function createContentIndexBridge(options: ContentIndexBridgeOptions) {
  const {
    delayMs = 15_000,
    restartMs = 60_000,
    lag = { intervalMs: 100, thresholdMs: 50, pauseMs: 2_000 },
    log = console,
    setTimeout: later = setTimeout,
    setInterval: every = setInterval,
    now = () => performance.now(),
  } = options;
  let worker: ContentIndexPort | null = null;
  let supervisor: Fiber.Fiber<void> | undefined;
  const drained = Deferred.makeUnsafe<void>();
  let draining = false;
  let stopping: Promise<void> | undefined;
  // Bun timers here must not keep a draining server alive.
  const delay = (ms: number) =>
    Effect.callback<void>((resume) => {
      const timer = later(() => resume(Effect.void), ms);
      timer.unref?.();
      return Effect.sync(() => timer[Symbol.dispose]());
    });

  function terminate(started: ContentIndexPort) {
    started.onmessage = null;
    started.onerror = null;
    started.terminate();
    if (worker === started) {
      worker = null;
      if (draining) Deferred.doneUnsafe(drained, Effect.void);
    }
  }

  function failed(reason: string) {
    if (draining) {
      log.error(
        `Nimbus's content indexer failed while stopping: ${reason}. The next crawl will check for missing changes.`,
      );
      return;
    }
    log.error(
      `Nimbus's index of words inside files stopped: ${reason}. Searching by name is unaffected; it starts again in ${Math.round(restartMs / 1000)} s and picks up where it was.`,
    );
  }

  function connect(
    started: ContentIndexPort,
    crash: Deferred.Deferred<string>,
  ) {
    worker = started;
    started.onmessage = (event) => {
      if (worker !== started) return;
      const message = event.data;
      if (draining && message.type !== "stopped") {
        if (message.type === "failed" || message.type === "embedding-failed")
          failed(message.message);
        return;
      }
      switch (message.type) {
        case "crawled":
          if (message.report.crawled)
            log.info(
              `Nimbus read the words of ${message.report.read} of ${message.report.files} files in ${message.report.elapsedMs} ms for search${message.report.removed ? `, and forgot ${message.report.removed} that are gone` : ""}.`,
            );
          return;
        case "failed":
          log.error(
            `Nimbus could not update the index of words inside files: ${message.message}. Searching by name is unaffected; it tries again with the next change and at the next disk check.`,
          );
          return;
        case "embedded":
          log.info(
            `Nimbus embedded the text of ${message.report.files} files in ${message.report.elapsedMs} ms for search by meaning; it holds ${message.report.chunks} passages.`,
          );
          return;
        case "embedding-failed":
          log.error(
            `Nimbus could not update search by meaning: ${message.message}. Search inside files still finds files by their words.`,
          );
          return;
        case "meaning-off":
          log.info(
            `Search inside files matches words only: ${message.reason}.`,
          );
          return;
        case "stopped":
          terminate(started);
          return;
      }
    };
    started.onerror = (event) => {
      if (worker !== started) return;
      terminate(started);
      if (draining) failed(event.message);
      else Deferred.doneUnsafe(crash, Effect.succeed(event.message));
    };
    started.postMessage({
      type: "start",
      root: options.root(),
      database: options.database(),
      vectors: options.vectors(),
    });
  }

  function monitor() {
    let last = now();
    const monitoring = every(() => {
      if (draining) return;
      const at = now();
      const late = at - last - lag.intervalMs;
      last = at;
      if (late > lag.thresholdMs)
        active()?.postMessage({ type: "pause", ms: lag.pauseMs });
    }, lag.intervalMs);
    monitoring.unref?.();
    return monitoring;
  }

  const supervise = Effect.fn("ContentIndexBridge.supervise")(function* () {
    yield* delay(delayMs);
    yield* Effect.acquireDisposable(Effect.sync(monitor));
    while (!draining) {
      const crash = Deferred.makeUnsafe<string>();
      const connected = yield* Effect.result(
        Loop.operation(() => connect(options.spawn(), crash)),
      );
      if (Result.isFailure(connected)) {
        if (worker) terminate(worker);
        failed(String(connected.failure.cause));
      } else {
        failed(yield* Deferred.await(crash));
      }
      yield* delay(restartMs);
    }
  });

  const drain = Effect.fn("ContentIndexBridge.drain")(function* () {
    if (draining) return yield* Deferred.await(drained);
    draining = true;
    if (supervisor) yield* Fiber.interrupt(supervisor);
    const started = worker;
    if (!started) {
      yield* Deferred.succeed(drained, undefined);
      return;
    }
    yield* Loop.operation(() => started.postMessage({ type: "stop" })).pipe(
      Effect.catch(({ cause }) =>
        Effect.sync(() => {
          terminate(started);
          failed(String(cause));
        }),
      ),
    );
    yield* Deferred.await(drained);
  });

  const startScoped = Effect.fn("ContentIndexBridge.start")(function* () {
    if (draining || supervisor) return;
    supervisor = yield* Effect.acquireRelease(
      Effect.forkScoped(Effect.scoped(supervise()), { startImmediately: true }),
      () => drain(),
    );
  });

  const active = () => (draining ? null : worker);
  return {
    startScoped: startScoped(),
    /** Start indexing after the startup delay. */
    start() {
      if (draining) return;
      supervisor ??= Effect.runFork(Effect.scoped(supervise()));
    },
    changed: (absolute: string) =>
      active()?.postMessage({ type: "changed", path: absolute }),
    relocated: (from: string, to: string) =>
      active()?.postMessage({ type: "relocated", from, to }),
    rescan: () => active()?.postMessage({ type: "rescan" }),
    /** Stop for good, as a draining server does; what was read is written first. */
    stop() {
      return (stopping ??= Effect.runPromise(drain()));
    },
  };
}

/** The content index's database file, beside Nimbus's own database in the config root. */
export const contentIndexFile = () =>
  path.join(getConfigRoot(), "content-index.db");

/** The vector store's database file, beside the content index. */
export const contentVectorsFile = () =>
  path.join(getConfigRoot(), "content-vectors.db");

/**
 * How long after startup the content indexer starts: `NIMBUS_CONTENT_INDEX_DELAY_MS`, from 0 to
 * an hour, by default 15 seconds. Other values use the default.
 */
export function contentIndexDelayMs() {
  const configured = process.env.NIMBUS_CONTENT_INDEX_DELAY_MS?.trim() ?? "";
  const ms = configured === "" ? Number.NaN : Number(configured);
  return Number.isInteger(ms) && ms >= 0 && ms <= 3_600_000 ? ms : 15_000;
}

const server = createContentIndexBridge({
  delayMs: contentIndexDelayMs(),
  spawn: () =>
    new Worker(new URL("./content-index.worker.ts", import.meta.url), {
      type: "module",
    }),
  root: getDataRoot,
  database: contentIndexFile,
  vectors: contentVectorsFile,
});

/** Start indexing the words inside files, after a delay. */
export const ensureContentIndex = () => server.start();
export const startContentIndex = server.startScoped;

/** End indexing for good, as a draining server does. */
export const stopContentIndex = () => server.stop();

/** Forward a watcher event, by absolute path. */
export const notifyContentChange = (absolute: string) =>
  server.changed(absolute);

/** Nimbus moved the drive path `from` to `to`: the index moves its rows without reading. */
export const notifyContentMove = (from: string, to: string) =>
  server.relocated(from, to);

/** The watcher lost events: crawl again. */
export const requestContentRescan = () => server.rescan();
