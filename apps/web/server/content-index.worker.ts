import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
// The content index's only writer, in a Bun Worker so its batches never hold the server's event
// loop. Files are read in bounded processes it starts (content-extractors.ts); where the semantic
// assets are installed, what it reads is embedded in another (content-embedder.ts) into the
// vector store beside it, for search by meaning.
import path from "node:path";
import * as Schedule from "effect/Schedule";
import { IndexingFailure } from "./contracts/content-indexing";
import * as Loop from "./implementation/content-index-loop";
import * as VectorIndex from "./implementation/content-vector-indexer";
import { MediaIndexer } from "./media-indexer";
import { availableParallelism } from "node:os";
import {
  ContentIndex,
  type ContentIndexWriter,
} from "@nimbus/api/content-index";
import { ContentVectors } from "@nimbus/api/content-vectors";
import { SemanticAssets } from "@nimbus/api/semantic-assets";
import { ContentEmbedder } from "./content-embedder";
import { ContentExtractors } from "./content-extractors";
import { openContentIndexer } from "./content-indexer";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "./content-index-protocol";
import { describe } from "./content-vector-indexer";
import { reconcileIntervalMs } from "./search-protocol";

declare const self: Worker;

const post = (message: ContentIndexOutbound) => self.postMessage(message);

let owner: Scope.Closeable | undefined;
let indexer: Effect.Success<ReturnType<typeof openIndex>> | null = null;

/**
 * Threads for embedding: half the CPUs this process may use (Bun counts a container's CPU
 * quota), from one to four. It runs at the lowest priority, so they take only idle time.
 */
const embedThreads = () =>
  Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));

/** Embedding what `writer` holds into `file`, or null where it cannot run (said why). */
const startMeaning = Effect.fn("ContentIndex.startMeaning")(function* (
  writer: ContentIndexWriter,
  database: string,
  file: string,
) {
  const dir = SemanticAssets.dir();
  const extension = SemanticAssets.sqliteVec(dir);
  const model = SemanticAssets.model(dir);
  if (extension === null || model === null) {
    post({
      type: "meaning-off",
      reason: `sqlite-vec and the embedding model are not in ${dir}. Run \`sh scripts/semantic-assets.sh ${dir}\` to add them, or set NIMBUS_SEMANTIC_DIR to where they are; the Docker image has them`,
    });
    return null;
  }
  const opened = yield* Effect.result(
    Loop.operation(() =>
      ContentVectors.openWriter(
        { file, contentIndex: database, extension },
        ContentEmbedder.vectorModel(model),
      ),
    ),
  );
  if (Result.isFailure(opened)) {
    post({
      type: "meaning-off",
      reason: `the vector store ${file} could not be opened with ${extension}: ${describe(opened.failure.cause)}. Delete the file to rebuild it, or run scripts/semantic-assets.sh again`,
    });
    return null;
  }
  const vectors = opened.success;
  yield* Effect.addFinalizer(() => Effect.sync(vectors.close));
  const embedder = ContentEmbedder.open({
    model,
    threads: embedThreads(),
    priority: "low",
  });
  const failed = (message: string) =>
    post({ type: "embedding-failed", message });
  const job = yield* VectorIndex.make({
    content: writer,
    vectors,
    embedder: {
      documents: (texts, ms) =>
        embedder
          .documents(texts, ms)
          .pipe(Effect.mapError((cause) => new IndexingFailure({ cause }))),
    },
    report: (report) => post({ type: "embedded", report }),
    failed,
    error: (error) => failed(describe(error)),
  });
  yield* Loop.launch(job, embedder.close);
  return job;
});

const openIndex = Effect.fn("ContentIndex.open")(function* (
  message: Extract<ContentIndexInbound, { type: "start" }>,
) {
  const writer = yield* Effect.acquireRelease(
    Effect.sync(() => ContentIndex.openWriter(message.database)),
    (resource) => Effect.sync(() => resource.close()),
  );
  const meaning = yield* startMeaning(
    writer,
    message.database,
    message.vectors,
  );
  // What the content indexer writes may need embedding, or forgetting.
  const told = <T>(change: T) => {
    meaning?.nudge();
    return change;
  };
  const extractors = yield* Effect.acquireRelease(
    Effect.sync(() => ContentExtractors.open()),
    (resource) => Effect.sync(resource.close),
  );
  const media = yield* MediaIndexer.make(
    message.root,
    path.dirname(message.database),
  ).pipe(
    Effect.catch((error) =>
      Effect.as(
        Effect.logWarning(
          "Nimbus could not start the media cache. Previews will read file headers on demand.",
          error,
        ),
        undefined,
      ),
    ),
  );
  const started = yield* openContentIndexer({
    media,
    root: message.root,
    writer: {
      ...writer,
      write: (entries) => told(writer.write(entries)),
      remove: (paths) => told(writer.remove(paths)),
    },
    extractors,
    report: (report) => post({ type: "crawled", report }),
    failed: (error) => post({ type: "failed", message: describe(error) }),
  });
  yield* Loop.launch(started);
  const interval = reconcileIntervalMs();
  yield* Effect.sync(started.rescan).pipe(
    Effect.repeat(Schedule.fixed(interval)),
    Effect.delay(interval),
    Effect.forkScoped,
  );
  return {
    changed: started.changed,
    relocated: started.relocated,
    rescan: started.rescan,
    pause(ms: number) {
      started.pause(ms);
      meaning?.pause(ms);
      media?.pause(ms);
    },
  };
});

self.onmessage = (event: MessageEvent<ContentIndexInbound>) => {
  const message = event.data;
  switch (message.type) {
    case "start": {
      if (indexer) return;
      const scope = Scope.makeUnsafe();
      owner = scope;
      indexer = Effect.runSync(
        openIndex(message).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        ),
      );
      return;
    }
    case "changed":
      indexer?.changed(message.path);
      return;
    case "relocated":
      try {
        indexer?.relocated(message.from, message.to);
      } catch (error) {
        post({ type: "failed", message: describe(error) });
      }
      return;
    case "rescan":
      indexer?.rescan();
      return;
    case "pause":
      indexer?.pause(message.ms);
      return;
    case "stop": {
      self.onmessage = null;
      const closing = owner ? Scope.close(owner, Exit.void) : Effect.void;
      void Effect.runPromise(closing).then(
        () => post({ type: "stopped" }),
        (error: unknown) => {
          post({ type: "failed", message: describe(error) });
          post({ type: "stopped" });
        },
      );
      return;
    }
  }
};
