// Runs in a Bun Worker, and starts the scan workers large searches use. It
// may import only packages and the protocol beside it.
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
  applyChange,
  crawl,
  reconcile,
  type Serialize,
  type UnreadableFolder,
} from "@nimbus/api/search-crawler";
import {
  createSearchIndex,
  type SearchIndex,
  type SearchRequest,
} from "@nimbus/api/search-index";
import { createScanPool, searchWithPool } from "@nimbus/api/search-scan-pool";
import {
  reconcileIntervalMs,
  type SearchInbound,
  type SearchOutbound,
} from "./search-protocol";
import { SearchQueue } from "./search-queue";
import { ContentEmbedder } from "./content-embedder";
import { WordPiece } from "./content-wordpiece";
import { createQueryVectors, type QueryVectors } from "./content-query-vectors";

declare const self: Worker;

/** Beyond this many changes during a crawl, crawl again instead of replaying. */
const MAX_QUEUED = 100_000;

let root = "";
/** The content index's file, and a read-only connection once the indexer has created it. */
let contentFile = "";
let contentReader: ContentIndexReader | null = null;
const content = () => (contentReader ??= ContentIndex.openReader(contentFile));
/** The vector store, and searches' vectors, where the semantic assets are installed. */
let vectorsFile = "";
let vectorsReader: ContentVectorsReader | null = null;
let queryVectors: QueryVectors | null = null;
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
    const embedder = ContentEmbedder.create({
      model,
      threads: 1,
      priority: "normal",
      idleMs: 10 * 60_000,
    });
    queryVectors = createQueryVectors({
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

/** The tools, for a search whose words the model knows well enough to embed; else null. */
function meaningFor(text: string) {
  const tools = meaningTools();
  return tools?.tokenizer.familiar(text) ? tools : null;
}

let live: SearchIndex = createSearchIndex(1 << 16);
let complete = false;
let queued: string[] | null = null;
let overflowed = false;
/** The index a crawl is filling; it alone mutates it until the queue replays. */
let building: SearchIndex | null = null;
let changes = Promise.resolve();
/** Storage usage requests wait for the first complete crawl, then read the root total. */
let markIndexed = () => {};
const indexed = new Promise<void>((resolve) => {
  markIndexed = resolve;
});

const post = (message: SearchOutbound) => self.postMessage(message);

/** Run index work in turn with watcher changes, so neither sees the other half done. */
const serialize: Serialize = (work) => {
  const result = changes.then(work);
  changes = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

let reconciling = false;
let reconcileAgain = false;
/** How many unreadable folders the last pass reported, so an unchanged count is not repeated. */
let reportedUnreadable = 0;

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
 * Catch up with the disk in place: the index keeps answering searches from its
 * current contents while each folder is compared with a fresh listing. Only
 * when freed id slots outnumber live entries, after heavy churn, is a second
 * index built instead, which also reclaims them.
 */
async function reconcileLive() {
  if (queued) {
    // The startup crawl replays changes itself; check again once it is done.
    reconcileAgain = true;
    return;
  }
  if (reconciling) {
    reconcileAgain = true;
    return;
  }
  reconciling = true;
  try {
    do {
      reconcileAgain = false;
      if (live.freedIds > Math.max(live.size, 1 << 16)) {
        await rebuild("reconcile");
        continue;
      }
      const started = performance.now();
      const pass = await reconcile(live, root, serialize);
      await serialize(async () => live.maybeCompact());
      post({
        type: "indexed",
        reason: "reconcile",
        entries: live.size,
        elapsedMs: Math.round(performance.now() - started),
        longestPauseMs: Math.round(pass.longestSliceMs),
      });
      shareUnreadable(pass.unreadableFolders);
      // Each folder is logged once where it is skipped; the count only when it changes.
      if (pass.unreadable && pass.unreadable !== reportedUnreadable)
        report(
          new Error(
            `${pass.unreadable} folders could not be read, so search and storage usage keep what was last seen in them. Check the permissions of the data root`,
          ),
        );
      reportedUnreadable = pass.unreadable;
    } while (reconcileAgain);
  } finally {
    reconciling = false;
  }
}

async function rebuild(reason: "startup" | "reconcile") {
  if (queued) return;
  queued = [];
  overflowed = false;
  const started = performance.now();
  // At startup the live index fills in place so early searches see partial results.
  const fresh =
    reason === "startup"
      ? live
      : // Room for every entry plus the root, so a same-size tree never doubles the arrays.
        createSearchIndex(Math.max(1 << 16, live.size + 1));
  building = fresh;
  try {
    shareUnreadable((await crawl(fresh, root)).unreadableFolders);
    for (let i = 0; i < queued.length; i++)
      await applyChange(fresh, root, queued[i]);
    live = fresh;
    complete = true;
    markIndexed();
    post({
      type: "indexed",
      reason,
      entries: fresh.size,
      elapsedMs: Math.round(performance.now() - started),
      longestPauseMs: null,
    });
  } finally {
    building = null;
    queued = null;
  }
  if (overflowed || reconcileAgain) void reconcileLive().catch(report);
}

/**
 * Searches waiting to run, taken in turn by caller. One runs per task, so a
 * cancel that arrives meanwhile (the user typed on, or the caller gave up)
 * removes its search before it runs, and one caller's burst never makes
 * everyone else's searches wait behind it.
 */
const searches = SearchQueue.create<
  | { kind: "names"; request: SearchRequest }
  | {
      kind: "content";
      request: ContentRequest & { deadline: number };
      arrivedAt: number;
    }
>();
let searchScheduled = false;
/** The search being answered, so a cancel can stop its scan workers. */
let answering: number | null = null;
/** Whether it was cancelled: a search inside files then skips its answer once its vector comes. */
let answeringCancelled = false;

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
  if (searchScheduled || answering !== null || searches.size === 0) return;
  searchScheduled = true;
  setTimeout(() => void runNextSearch(), 0);
}

async function runNextSearch() {
  searchScheduled = false;
  const next = searches.take();
  if (!next) return;
  const { id, item } = next;
  // Its caller has stopped waiting already; the bridge's cancel is on the way.
  if (
    item.request.deadline !== undefined &&
    Date.now() > item.request.deadline
  ) {
    scheduleSearch();
    return;
  }
  if (item.kind === "content") {
    answering = id;
    answeringCancelled = false;
    try {
      const tools = meaningFor(item.request.text);
      const vector = tools
        ? await tools.queryVectors.vector(item.request.text, item.arrivedAt)
        : null;
      // Cancelled while its words were embedded: nobody waits for it.
      if (!answeringCancelled)
        post({
          type: "content",
          id,
          answer: ContentSearch.answer(
            content(),
            item.request,
            tools && vector ? { vectors: tools.vectors, vector } : null,
          ),
        });
    } catch (error) {
      post({
        type: "error",
        id,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      answering = null;
    }
    scheduleSearch();
    return;
  }
  const request = item.request;
  answering = id;
  try {
    const answer = await searchWithPool(() => live, request, pool);
    // Null: cancelled while its scan ran; nobody waits for it.
    if (answer) post({ type: "result", id, answer: { ...answer, complete } });
  } catch (error) {
    post({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    answering = null;
  }
  scheduleSearch();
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
      void rebuild("startup").catch(report);
      // Catches anything the watcher missed: dropped events, edits while stopped.
      setInterval(
        () => void reconcileLive().catch(report),
        reconcileIntervalMs(),
      );
      return;
    case "changed":
      if (queued) {
        if (queued.length < MAX_QUEUED) queued.push(message.path);
        else overflowed = true;
      }
      // A startup crawl owns the live index; its queue replays this change.
      if (building === live) return;
      void serialize(() => applyChange(live, root, message.path)).catch(report);
      return;
    case "rescan":
      void reconcileLive().catch(report);
      return;
    case "usage":
      void indexed.then(() =>
        post({ type: "usage", id: message.id, bytes: live.bytesAt("") ?? 0 }),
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
      meaningFor(message.request.text)?.queryVectors.start(
        message.request.text,
      );
      searches.add(message.id, message.caller, {
        kind: "content",
        request: message.request,
        arrivedAt: Date.now(),
      });
      scheduleSearch();
      return;
    case "snippets":
      // A page's worth of hits, each a small decompression: answered at once.
      try {
        post({
          type: "snippets",
          id: message.id,
          snippets: ContentSearch.snippets(
            content(),
            message.query,
            message.hits,
          ),
        });
      } catch (error) {
        post({
          type: "error",
          id: message.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    case "cancel":
      searches.remove(message.id);
      if (answering === message.id) {
        pool?.stop();
        answeringCancelled = true;
      }
      return;
  }
};
