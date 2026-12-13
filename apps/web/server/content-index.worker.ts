import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
// The content index's only writer, in a Bun Worker so its batches never hold the server's event
// loop. Files are read in bounded processes it starts (content-extractors.ts); where the semantic
// assets are installed, what it reads is embedded in another (content-embedder.ts) into the
// vector store beside it, for search by meaning.
import path from "node:path";
import { MediaCacheFailure } from "./contracts/media";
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
import { createContentIndexer, type ContentIndexer } from "./content-indexer";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "./content-index-protocol";
import {
  createVectorIndexer,
  type VectorIndexer,
} from "./content-vector-indexer";
import { reconcileIntervalMs } from "./search-protocol";

declare const self: Worker;

const post = (message: ContentIndexOutbound) => self.postMessage(message);
const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

let owner: Scope.Closeable | undefined;
let indexer: ContentIndexer | null = null;
let meaning: VectorIndexer | null = null;
let media: MediaIndexer | undefined;

/**
 * Threads for embedding: half the CPUs this process may use (Bun counts a container's CPU
 * quota), from one to four. It runs at the lowest priority, so they take only idle time.
 */
const embedThreads = () =>
  Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));

/** Embedding what `writer` holds into `file`, or null where it cannot run (said why). */
function startMeaning(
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
  let vectors;
  try {
    vectors = ContentVectors.openWriter(
      { file, contentIndex: database, extension },
      ContentEmbedder.vectorModel(model),
    );
  } catch (error) {
    post({
      type: "meaning-off",
      reason: `the vector store ${file} could not be opened with ${extension}: ${describe(error)}. Delete the file to rebuild it, or run scripts/semantic-assets.sh again`,
    });
    return null;
  }
  const embedder = ContentEmbedder.create({
    model,
    threads: embedThreads(),
    priority: "low",
  });
  const started = createVectorIndexer({
    content: writer,
    vectors,
    embedder,
    report: (report) => post({ type: "embedded", report }),
    failed: (message) => post({ type: "embedding-failed", message }),
  });
  started.start();
  return {
    indexer: started,
    async stop() {
      const stopping = started.stop();
      // Ends a batch being embedded at once; it is embedded again after a restart.
      embedder.close();
      try {
        await stopping;
      } finally {
        vectors.close();
      }
    },
  };
}

const reconcile = (started: ContentIndexer) =>
  setInterval(() => started.rescan(), reconcileIntervalMs());

const openIndex = Effect.fn("ContentIndex.open")(function* (
  message: Extract<ContentIndexInbound, { type: "start" }>,
) {
  const writer = yield* Effect.acquireRelease(
    Effect.sync(() => ContentIndex.openWriter(message.database)),
    (resource) => Effect.sync(() => resource.close()),
  );
  const vectors = yield* Effect.acquireRelease(
    Effect.sync(() => startMeaning(writer, message.database, message.vectors)),
    (service) => (service ? Effect.promise(() => service.stop()) : Effect.void),
  );
  meaning = vectors?.indexer ?? null;
  // What the content indexer writes may need embedding, or forgetting.
  const told = <T>(change: T) => {
    meaning?.nudge();
    return change;
  };
  const extractors = yield* Effect.acquireRelease(
    Effect.sync(() => ContentExtractors.create()),
    (resource) => Effect.sync(resource.close),
  );
  media = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        MediaIndexer.start(message.root, path.dirname(message.database)),
      catch: (cause) => new MediaCacheFailure({ cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(
            "Nimbus could not start the media cache. Previews will read file headers on demand.",
            error,
          ),
          undefined,
        ),
      ),
    ),
    (service) => (service ? Effect.promise(service.stop) : Effect.void),
  );
  const started = createContentIndexer({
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
  yield* Effect.acquireRelease(
    Effect.sync(() => started.start()),
    () => Effect.promise(() => started.stop()),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => reconcile(started)),
    (timer) => Effect.sync(() => clearInterval(timer)),
  );
  return started;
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
      meaning?.pause(message.ms);
      media?.pause(message.ms);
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
