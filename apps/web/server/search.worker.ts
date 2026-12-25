import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import * as Reconciliation from "./implementation/search-reconciliation";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import {
  ContentIndex,
  type ContentIndexReader,
} from "@nimbus/api/content-index";
import { ContentSearch, type ContentRequest } from "@nimbus/api/content-search";
import {
  ContentVectors,
  type ContentVectorsReader,
} from "@nimbus/api/content-vectors";
import { SemanticAssets, type ModelFiles } from "@nimbus/api/semantic-assets";
import {
  applyChangeEffect,
  crawlEffect,
  reconcileEffect,
  type UnreadableFolder,
} from "@nimbus/api/search-crawler";
import type { SearchRequest } from "@nimbus/api/search-index";
import {
  createScanPool,
  searchWithPoolEffect,
} from "@nimbus/api/search-scan-pool";
import {
  reconcileIntervalMs,
  type SearchInbound,
  type SearchOutbound,
} from "./search-protocol";
import { SearchQueue } from "./search-queue";
import { ContentEmbedder } from "./content-embedder";
import { WordPiece } from "./content-wordpiece";
import { openQueryVectors } from "./content-query-vectors";

declare const self: Worker;

let root = "";
/** The content index's file, and a read-only connection once the indexer has created it. */
let contentFile = "";
let contentReader: ContentIndexReader | null = null;
const content = () => (contentReader ??= ContentIndex.openReader(contentFile));
/** The vector store, and searches' vectors, where the semantic assets are installed. */
let vectorsFile = "";
let vectorsReader: ContentVectorsReader | null = null;
let queryVectors: ReturnType<typeof openQueryVectors> | null = null;
/** Found once: they are part of the image, or installed by hand before a restart. */
let assets: {
  extension: string;
  model: ModelFiles;
  tokenizer: WordPiece;
} | null = null;
let meaningOff = false;

/**
 * The vector store and a way to embed searches, or null where search by meaning cannot run:
 * no assets, or a store that would not open (said once; searches then match words only).
 */
function meaningTools() {
  if (meaningOff) return null;
  if (assets === null) {
    const dir = SemanticAssets.dir();
    const extension = SemanticAssets.sqliteVec(dir);
    const model = SemanticAssets.model(dir);
    if (extension === null || model === null) {
      meaningOff = true;
      return null;
    }
    assets = {
      extension,
      model,
      tokenizer: WordPiece.fromVocab(readFileSync(model.vocab, "utf8")),
    };
  }
  const { extension, model, tokenizer } = assets;
  try {
    vectorsReader ??= ContentVectors.openReader(
      { file: vectorsFile, contentIndex: contentFile, extension },
      ContentEmbedder.vectorModel(model),
    );
  } catch (error) {
    meaningOff = true;
    report(
      new Error(
        `Search by meaning is off until restart: the vector store ${vectorsFile} could not be opened (${error instanceof Error ? error.message : String(error)}). Search inside files still finds words`,
      ),
    );
    return null;
  }
  if (vectorsReader === null) return null;
  if (queryVectors === null) {
    // One thread at normal priority: a search is one short passage, embedded in a few ms.
    const embedder = ContentEmbedder.open({
      model,
      threads: 1,
      priority: "normal",
      idleMs: 10 * 60_000,
    });
    queryVectors = openQueryVectors({
      embed: (text) => embedder.query(text, 15_000),
      failed: (message) =>
        report(
          new Error(
            `A search's meaning could not be embedded (${message}); searches match words only for a minute`,
          ),
        ),
    });
  }
  return { vectors: vectorsReader, queryVectors, tokenizer };
}

/**
 * The tools, for a search whose words the model knows well enough to embed and that does not
 * continue one ranked by words alone; else null.
 */
function meaningFor({ text, ranking }: ContentRequest) {
  if (ranking === "words") return null;
  const tools = meaningTools();
  return tools?.tokenizer.familiar(text) ? tools : null;
}

const post = (message: SearchOutbound) => self.postMessage(message);

const index = Reconciliation.make({
  crawl: (fresh) => crawlEffect(fresh, root),
  change: (live, absolute) => applyChangeEffect(live, root, absolute),
  reconcile: (live, gate, pass) => reconcileEffect(live, root, gate, pass),
  post,
  unreadable: shareUnreadable,
});

const update = (operation: Effect.Effect<void, DriveFailure>) =>
  operation.pipe(
    Effect.catchTags({
      DriveFailure: ({ cause }) => Effect.sync(() => report(cause)),
    }),
  );

/** Tell the server which folders could not be read, so the watcher logs and rechecks them. */
function shareUnreadable(folders: readonly UnreadableFolder[]) {
  if (folders.length)
    post({
      type: "unreadable",
      folders: folders.map((folder) => ({
        path: path.join(root, folder.path),
        code: folder.code,
      })),
    });
}

/**
 * Searches waiting to run, taken in turn by caller. One runs per task, so a
 * cancel that arrives meanwhile (the user typed on, or the caller gave up)
 * removes its search before it runs, and one caller's burst never makes
 * everyone else's searches wait behind it.
 */
type Pending =
  | { kind: "names"; request: SearchRequest }
  | {
      kind: "content";
      request: ContentRequest & { deadline: number };
      arrivedAt: number;
    };
const searches = SearchQueue.create<Pending>();
type SearchState =
  | { phase: "idle" }
  | { phase: "scheduled" }
  | { phase: "answering"; id: number; fiber: Fiber.Fiber<void> };
let state: SearchState = { phase: "idle" };

/**
 * Scan workers for large searches: one fewer than the CPUs this process may
 * use, at most eight, and none with fewer than three. Measured with the
 * search benchmark, unpinned and pinned to four cores. One search uses them
 * at a time, so they never take more than that many cores however many
 * people search.
 */
const scanThreads = Math.min(8, availableParallelism() - 1);
const pool =
  scanThreads >= 2
    ? createScanPool(
        () => new Worker(new URL("./search-scan.worker.ts", import.meta.url)),
        scanThreads,
      )
    : null;

function scheduleSearch() {
  if (state.phase !== "idle" || searches.size === 0) return;
  state = { phase: "scheduled" };
  setTimeout(runNextSearch, 0);
}

const answer = Effect.fn("SearchWorker.answer")(function* (
  id: number,
  item: Pending,
) {
  if (item.kind === "names") {
    const result = yield* searchWithPoolEffect(
      index.current,
      item.request,
      pool,
    );
    if (result)
      post({
        type: "result",
        id,
        answer: { ...result, complete: index.complete() },
      });
    return;
  }
  const tools = yield* check("open semantic search", () =>
    meaningFor(item.request),
  );
  const vector = tools
    ? yield* tools.queryVectors.vector(item.request.text, item.arrivedAt)
    : null;
  const result = yield* check("search file contents", () =>
    ContentSearch.answer(
      content(),
      item.request,
      tools && vector ? { vectors: tools.vectors, vector } : null,
    ),
  );
  post({ type: "content", id, answer: result });
});

/** Lets searches, cancels and index updates that arrived meanwhile be handled. */
const yieldToMessages = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(handle));
});

const answerSnippets = Effect.fn("SearchWorker.answerSnippets")(function* ({
  id,
  query,
  hits,
}: Extract<SearchInbound, { type: "snippets" }>) {
  const snippets = yield* Effect.forEach(hits, (hit) =>
    check("load matching passages", () =>
      ContentSearch.snippets(content(), query, [hit]),
    ).pipe(Effect.tap(() => yieldToMessages)),
  );
  post({ type: "snippets", id, snippets: snippets.flat() });
});

const answerError = (id: number) => (cause: unknown) =>
  Effect.sync(() =>
    post({
      type: "error",
      id,
      message: cause instanceof Error ? cause.message : String(cause),
    }),
  );

function runNextSearch() {
  state = { phase: "idle" };
  const next = searches.take();
  if (!next) return;
  const { id, item } = next;
  if (
    item.request.deadline !== undefined &&
    Date.now() > item.request.deadline
  ) {
    scheduleSearch();
    return;
  }
  const fiber = Effect.runFork(
    answer(id, item).pipe(
      Effect.catchTags({
        DriveFailure: ({ cause }) => answerError(id)(cause),
      }),
    ),
  );
  state = { phase: "answering", id, fiber };
  fiber.addObserver(() => {
    state = { phase: "idle" };
    scheduleSearch();
  });
}

function report(error: unknown) {
  post({
    type: "failed",
    message: error instanceof Error ? error.message : String(error),
  });
}

self.onmessage = (event: MessageEvent<SearchInbound>) => {
  const message = event.data;
  switch (message.type) {
    case "start":
      root = message.root;
      contentFile = message.contentIndex;
      vectorsFile = message.contentVectors;
      Effect.runFork(update(index.rescan));
      // The periodic tick runs independently so a long crawl coalesces missed passes.
      Effect.runFork(
        update(index.rescan).pipe(
          Effect.schedule(Schedule.fixed(reconcileIntervalMs())),
        ),
      );
      return;
    case "changed":
      Effect.runFork(update(index.changed(message.path)));
      return;
    case "rescan":
      Effect.runFork(update(index.rescan));
      return;
    case "usage":
      Effect.runFork(
        index.usage.pipe(
          Effect.tap((bytes) =>
            Effect.sync(() => post({ type: "usage", id: message.id, bytes })),
          ),
        ),
      );
      return;
    case "search":
      searches.add(message.id, message.caller, {
        kind: "names",
        request: message.request,
      });
      scheduleSearch();
      return;
    case "content":
      // Its words are embedded while it waits its turn.
      meaningFor(message.request)?.queryVectors.start(message.request.text);
      searches.add(message.id, message.caller, {
        kind: "content",
        request: message.request,
        arrivedAt: Date.now(),
      });
      scheduleSearch();
      return;
    case "snippets":
      // A long file takes many milliseconds to look through, so other work runs between hits.
      Effect.runFork(
        answerSnippets(message).pipe(
          Effect.catchTags({
            DriveFailure: ({ cause }) => answerError(message.id)(cause),
          }),
        ),
      );
      return;
    case "cancel":
      searches.remove(message.id);
      if (state.phase === "answering" && state.id === message.id)
        Effect.runFork(Fiber.interrupt(state.fiber));
      return;
  }
};
