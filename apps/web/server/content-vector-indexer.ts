import * as Effect from "effect/Effect";
import { IndexingFailure } from "./contracts/content-indexing";
import * as VectorIndexerJob from "./implementation/content-vector-indexer";
import type { ContentIndexWriter } from "@nimbus/api/content-index";
import type { ContentVectorsWriter } from "@nimbus/api/content-vectors";
import type { ContentEmbedder } from "./content-embedder";

/**
 * Keeps the vector store (@nimbus/api/content-vectors) in line with the content index, in the
 * indexer worker beside the content indexer (content-indexer.ts): it embeds the text of every
 * file the content index holds whose vectors are missing or from another version, a few files at
 * a time, in the embedding process (content-embedder.ts). What it has to do is always read from
 * the two stores, so a restart resumes where it stopped, a file read again is embedded again,
 * a file moved keeps its vectors, and a file gone loses them.
 *
 * `pause` holds it back while the server is busy, between batches, as it does the content
 * indexer. A batch that fails or runs out of time is tried a file at a time; a file that fails
 * alone is kept as failed until it changes, unless several in a row do, which says the embedder
 * is broken rather than the files: then it waits and tries again later.
 */
export type VectorIndexerOptions = {
  content: Pick<ContentIndexWriter, "text">;
  vectors: Pick<ContentVectorsWriter, "pending" | "write" | "prune" | "chunks">;
  embedder: Pick<ContentEmbedder, "documents">;
  /** Files asked for from the store at once. */
  batchDocs?: number;
  /** Characters of text sent in one request; a longer file goes alone. */
  batchChars?: number;
  /** How long a request may take: a base, and more for each character. */
  timeoutMs?: (chars: number) => number;
  /** Failures in a row, each of a file alone, after which the embedder is taken as broken. */
  brokenAfter?: number;
  /** How long to wait after that before trying again. */
  retryMs?: number;
  /** Told when the store has caught up, for the server's log. */
  report?: (report: EmbedReport) => void;
  /** Told of failures, for the server's log. */
  failed?: (message: string) => void;
};

export type EmbedReport = {
  /** Files embedded (or found failing) since the store last caught up. */
  files: number;
  /** Passages stored in all. */
  chunks: number;
  elapsedMs: number;
};

export function createVectorIndexer({
  embedder,
  failed,
  ...options
}: VectorIndexerOptions) {
  const job = Effect.runSync(
    VectorIndexerJob.make({
      ...options,
      embedder: {
        documents: (texts, timeoutMs) =>
          Effect.tryPromise({
            try: () => embedder.documents(texts, timeoutMs),
            catch: (cause) => new IndexingFailure({ cause }),
          }),
      },
      error: (error) => failed?.(describe(error)),
      failed,
    }),
  );
  let running: Promise<void> | undefined;
  return {
    start() {
      running ??= Effect.runPromise(job.run);
    },
    nudge: job.nudge,
    pause: job.pause,
    stop() {
      job.stop();
      return running ?? Promise.resolve();
    },
  };
}

export const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export type VectorIndexer = ReturnType<typeof createVectorIndexer>;
