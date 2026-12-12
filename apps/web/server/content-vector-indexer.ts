import type { ContentIndexWriter } from "@nimbus/api/content-index";
import type {
  ContentVectorsWriter,
  VectorDoc,
  VectorWrite,
} from "@nimbus/api/content-vectors";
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
  content,
  vectors,
  embedder,
  batchDocs = 32,
  batchChars = 64 * 1024,
  timeoutMs = (chars) => 60_000 + chars / 10,
  brokenAfter = 3,
  retryMs = 10 * 60_000,
  report = () => {},
  failed = () => {},
}: VectorIndexerOptions) {
  let stopped = false;
  let pausedUntil = 0;
  let wake: (() => void) | null = null;
  let dirty = true;
  /** Files embedded since the store last caught up, and since when. */
  let done = 0;
  let since = 0;
  /** Files that failed alone in a row. */
  let streak = 0;

  function nudge() {
    dirty = true;
    const wakeUp = wake;
    wake = null;
    wakeUp?.();
  }

  function idle(ms: number) {
    if (stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async function waitWhilePaused() {
    while (!stopped && Date.now() < pausedUntil)
      await idle(pausedUntil - Date.now());
  }

  /** Requests of at most `batchChars`, in order; a longer text goes alone. */
  function requests(texts: { doc: VectorDoc; text: string }[]) {
    const out: { doc: VectorDoc; text: string }[][] = [];
    let current: { doc: VectorDoc; text: string }[] = [];
    let size = 0;
    for (const each of texts) {
      if (current.length > 0 && size + each.text.length > batchChars) {
        out.push(current);
        current = [];
        size = 0;
      }
      current.push(each);
      size += each.text.length;
    }
    if (current.length > 0) out.push(current);
    return out;
  }

  /** Embed one request; on failure, each of its files alone. Returns whether to go on. */
  async function embed(request: { doc: VectorDoc; text: string }[]) {
    const chars = request.reduce((sum, each) => sum + each.text.length, 0);
    const result = await embedder.documents(
      request.map((each) => ({ id: each.doc.id, text: each.text })),
      timeoutMs(chars),
    );
    // Stopping ends the embedding process: what it was doing did not fail.
    if (stopped) return false;
    if (result.type === "done") {
      streak = 0;
      const writes: VectorWrite[] = request.map((each, index) => ({
        doc: each.doc,
        type: "chunks",
        chunks: result.value[index]?.chunks ?? [],
      }));
      vectors.write(writes);
      done += request.length;
      return true;
    }
    if (request.length > 1) {
      for (const each of request) {
        if (stopped) return false;
        await waitWhilePaused();
        if (stopped) return false;
        if (!(await embed([each]))) return false;
      }
      return true;
    }
    streak++;
    if (streak >= brokenAfter) {
      failed(
        `${streak} files in a row could not be embedded, the last (${request[0]?.doc.path}) with: ${result.message}. Search by meaning keeps what it has, and words still find every file; embedding tries again in ${Math.round(retryMs / 60_000)} minutes`,
      );
      streak = 0;
      await idle(retryMs);
      return false;
    }
    vectors.write(request.map((each) => ({ doc: each.doc, type: "failed" })));
    done++;
    return true;
  }

  async function run() {
    while (!stopped) {
      try {
        await waitWhilePaused();
        if (stopped) break;
        const pending = dirty ? vectors.pending(batchDocs) : [];
        if (pending.length === 0) {
          dirty = false;
          vectors.prune();
          if (done > 0)
            report({
              files: done,
              chunks: vectors.chunks(),
              elapsedMs: Date.now() - since,
            });
          done = 0;
          await idle(60_000);
          // Checked once a minute too: a nudge can be missed by a worker restarted meanwhile.
          dirty = true;
          continue;
        }
        if (done === 0) since = Date.now();
        // Read where the store said, in the same turn: the text is the version it names.
        const texts = pending.map((doc) => ({
          doc,
          text: content.text(doc.id) ?? "",
        }));
        for (const request of requests(texts)) {
          if (stopped) break;
          await waitWhilePaused();
          if (stopped) break;
          if (!(await embed(request))) break;
        }
      } catch (error) {
        failed(error instanceof Error ? error.message : String(error));
        await idle(5_000);
      }
    }
  }

  let running: Promise<void> | null = null;

  return {
    start() {
      running ??= run();
    },
    /** The content index changed: there may be files to embed or forget. */
    nudge,
    /** Embed nothing new for `ms`: the server is busy. */
    pause(ms: number) {
      pausedUntil = Math.max(pausedUntil, Date.now() + ms);
    },
    /** Stop after the request being embedded, storing what it gave. */
    async stop() {
      stopped = true;
      nudge();
      await running;
    },
  };
}

export type VectorIndexer = ReturnType<typeof createVectorIndexer>;
