import { TRPCError } from "@trpc/server";
import { getDataRoot } from "@nimbus/api/data-root";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { SearchFailure } from "./contracts/search";
import * as SearchRequests from "./implementation/search-requests";
import {
  provideContentIndex,
  type ContentSearchService,
} from "@nimbus/api/content-search";
import {
  provideNameIndex,
  type SearchService,
} from "@nimbus/api/search-service";
import { contentIndexFile, contentVectorsFile } from "./content-index-bridge";
import type { RateLimitRule } from "./rate-limit";
import type { SearchInbound, SearchOutbound } from "./search-protocol";

/** What the bridge needs from the search worker: a Bun Worker, or a fake in tests. */
export type SearchWorkerPort = {
  postMessage(message: SearchInbound): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<SearchOutbound>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
};

export type SearchBridgeOptions = {
  spawn: () => SearchWorkerPort;
  /** The data root the worker indexes, read when it starts. */
  root: () => string;
  /** The content index's database file, which the worker reads for searches inside files. */
  contentIndex: () => string;
  /** The vector store beside it, read for searches by meaning. */
  contentVectors: () => string;
  /** How long a search may take before its caller gets an error and the worker drops it. */
  queryTimeoutMs?: number;
  /** The first crawl of a large drive takes seconds; usage waits for it. */
  usageTimeoutMs?: number;
  /** Searches one caller may have waiting or running at once. */
  perCaller?: number;
  /** Searches everyone together may have waiting or running at once. */
  total?: number;
  /** Searches one caller may start: a burst of `limit`, refilled over `windowMs`. */
  rate?: RateLimitRule;
  /** Folders the index could not read, as each crawl or pass finds them. */
  unreadable?: (
    folders: Extract<SearchOutbound, { type: "unreadable" }>["folders"],
  ) => void;
};

const run = <A>(effect: Effect.Effect<A, SearchFailure>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.mapError(
        ({ code, message, cause }) => new TRPCError({ code, message, cause }),
      ),
    ),
  );

export function createSearchBridge(options: SearchBridgeOptions) {
  const duration = options.queryTimeoutMs ?? 5_000;
  const requests = SearchRequests.make({
    perCaller: options.perCaller ?? 4,
    total: options.total ?? 64,
    rate: options.rate ?? { limit: 600, windowMs: 60_000 },
  });
  const firstIndex = Deferred.makeUnsafe<void>();
  const indexedEffect = Deferred.await(firstIndex);
  let running: SearchWorkerPort | null = null;
  let stopped = false;

  function close(worker: SearchWorkerPort, failure: SearchFailure) {
    if (worker !== running) return;
    running = null;
    worker.onmessage = null;
    worker.onerror = null;
    requests.close(failure);
    worker.terminate();
  }

  function start() {
    const worker = options.spawn();
    running = worker;
    worker.onmessage = ({ data: message }) => {
      if (running !== worker) return;
      switch (message.type) {
        case "indexed":
          Deferred.doneUnsafe(firstIndex, Effect.void);
          console.info(
            `Nimbus search indexed ${message.entries} items in ${message.elapsedMs} ms (${message.reason})${message.longestPauseMs === null ? "" : `, longest pause ${message.longestPauseMs} ms`}.`,
          );
          return;
        case "failed":
          console.error(
            `Nimbus search index update failed: ${message.message}. Search may miss recent changes until the next reconciliation.`,
          );
          return;
        case "unreadable":
          options.unreadable?.(message.folders);
          return;
        default:
          requests.answer(message);
      }
    };
    worker.onerror = (event) => {
      if (worker !== running) return;
      console.error(
        "Nimbus search worker stopped. It restarts and re-indexes on the next search.",
        event.message,
      );
      close(
        worker,
        new SearchFailure({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "The search index restarted. Your files are unaffected; search again in a moment.",
        }),
      );
    };
    try {
      worker.postMessage({
        type: "start",
        root: options.root(),
        contentIndex: options.contentIndex(),
        contentVectors: options.contentVectors(),
      });
    } catch (cause) {
      close(worker, startFailure(cause));
      throw cause;
    }
    return worker;
  }

  const startFailure = (cause: unknown) =>
    new SearchFailure({
      code: "INTERNAL_SERVER_ERROR",
      message:
        "The search worker could not start. Your files are unaffected. Try again.",
      cause,
    });
  const unavailable = new SearchFailure({
    code: "SERVICE_UNAVAILABLE",
    message:
      "This Nimbus server is handing over to a newer one and no longer searches. Search again.",
  });
  const port = Effect.suspend(() =>
    stopped
      ? unavailable
      : Effect.try({
          try: () => running ?? start(),
          catch: startFailure,
        }),
  );

  const names = {
    search: (request, { caller, signal }) =>
      requests.submit(port, {
        caller,
        signal,
        duration,
        timeout:
          "Search took too long to answer. The index may still be starting; try again shortly.",
        message: (id, deadline) => ({
          type: "search",
          id,
          caller,
          request: { ...request, deadline },
        }),
        read: (reply) => (reply.type === "result" ? reply.answer : undefined),
      }),
    usage: requests.submit(port, {
      duration: options.usageTimeoutMs ?? 120_000,
      timeout:
        "Storage usage is not available yet: the drive is still being indexed after startup. Try again in a minute.",
      message: (id) => ({ type: "usage", id }),
      read: (reply) => (reply.type === "usage" ? reply.bytes : undefined),
    }),
  } satisfies Parameters<typeof provideNameIndex>[0];

  const contents = {
    search: (request, { caller, signal }) =>
      requests.submit(port, {
        caller,
        signal,
        duration,
        timeout:
          "Searching inside files took too long to answer. Try again shortly.",
        message: (id, deadline) => ({
          type: "content",
          id,
          caller,
          request: { ...request, deadline },
        }),
        read: (reply) => (reply.type === "content" ? reply.answer : undefined),
      }),
    snippets: (query, hits) =>
      hits.length === 0
        ? Effect.succeed([])
        : requests.submit(port, {
            duration,
            timeout:
              "Showing the text that matched took too long. Try again shortly.",
            message: (id) => ({
              type: "snippets",
              id,
              query,
              hits: [...hits],
            }),
            read: (reply) =>
              reply.type === "snippets" ? reply.snippets : undefined,
          }),
  } satisfies Parameters<typeof provideContentIndex>[0];

  const service: SearchService = {
    search: (request, options) => run(names.search(request, options)),
    usage: () => run(names.usage),
  };
  const contentService: ContentSearchService = {
    search: (request, options) => run(contents.search(request, options)),
    snippets: (query, hits) => run(contents.snippets(query, hits)),
  };
  return {
    names,
    contents,
    service,
    contentService,
    startEffect: Effect.asVoid(port),
    start: () => void Effect.runSync(port),
    indexedEffect,
    get indexed() {
      return Effect.runPromise(indexedEffect);
    },
    stop() {
      stopped = true;
      if (running) close(running, unavailable);
    },
    rescan: () => running?.postMessage({ type: "rescan" }),
    changed: (path: string) => running?.postMessage({ type: "changed", path }),
  };
}

let unreadableListener: NonNullable<
  SearchBridgeOptions["unreadable"]
> = () => {};

const server = createSearchBridge({
  spawn: () =>
    new Worker(new URL("./search.worker.ts", import.meta.url), {
      type: "module",
    }),
  root: getDataRoot,
  contentIndex: contentIndexFile,
  contentVectors: contentVectorsFile,
  unreadable: (folders) => unreadableListener(folders),
});

/**
 * Start the index and register it as the API's search service. `onUnreadable` hears of
 * folders it could not read.
 */
export const startSearchIndex = Effect.fn("SearchBridge.start")(function* (
  onUnreadable: NonNullable<SearchBridgeOptions["unreadable"]> = () => {},
) {
  unreadableListener = onUnreadable;
  yield* server.startEffect;
  provideNameIndex(server.names);
  provideContentIndex(server.contents);
});

export const ensureSearchIndex = (
  onUnreadable?: SearchBridgeOptions["unreadable"],
) => Effect.runSync(startSearchIndex(onUnreadable));

/** Resolves once the drive index has been built for the first time since startup. */
export const searchIndexedEffect = server.indexedEffect;
export const searchIndexed = () => server.indexed;

/** End the drive index for good, as a draining server does. */
export const stopSearchIndex = () => server.stop();

/** The watcher lost events, so walk the drive again to catch up. */
export function requestSearchRescan() {
  server.rescan();
}

/** Forward a watcher event so the index re-checks that path on disk. */
export function notifySearchChange(absolutePath: string) {
  server.changed(absolutePath);
}
