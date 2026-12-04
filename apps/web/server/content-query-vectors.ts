import type { Embedded } from "./content-embedder";

/**
 * Searches' vectors, for search by meaning, within a latency budget: a search waits at most
 * `budgetMs` from when it arrived for its words to be embedded, then goes on with words alone.
 * An embedding that comes later is kept for the next search with the same words (a later page,
 * or the same search again), as are the last `cacheSize` that came in time. After a failure the
 * embedder rests for `restMs`, so a broken one is not started again for every search.
 */
export type QueryVectorsOptions = {
  embed: (text: string) => Promise<Embedded<Float32Array>>;
  budgetMs?: number;
  cacheSize?: number;
  restMs?: number;
  now?: () => number;
  /** Told of failures, for the server's log. */
  failed?: (message: string) => void;
};

/** How long words are embedded for: a search box's worth; longer adds nothing it can use. */
const MAX_CHARS = 1_000;

export function createQueryVectors({
  embed,
  budgetMs = 400,
  cacheSize = 64,
  restMs = 60_000,
  now = () => Date.now(),
  failed = () => {},
}: QueryVectorsOptions) {
  /** Embeddings by text, done or on the way, oldest first. */
  const known = new Map<string, Promise<Float32Array | null>>();
  let restingUntil = 0;

  function start(typed: string) {
    const text = typed.trim().slice(0, MAX_CHARS);
    const existing = known.get(text);
    if (existing) {
      // Most recent last, so the oldest is dropped first.
      known.delete(text);
      known.set(text, existing);
      return existing;
    }
    if (text === "" || now() < restingUntil) return null;
    const embedding = embed(text).then((result) => {
      if (result.type === "done") return result.value;
      known.delete(text);
      restingUntil = now() + restMs;
      failed(result.message);
      return null;
    });
    known.set(text, embedding);
    while (known.size > cacheSize) {
      const oldest = known.keys().next().value;
      if (oldest === undefined) break;
      known.delete(oldest);
    }
    return embedding;
  }

  return {
    /** Start embedding `typed` as a search arrives, so the wait overlaps its queueing. */
    start: (typed: string) => void start(typed),
    /**
     * The vector of `typed`, or null when there is none by `arrivedAt + budgetMs`: the
     * embedder is resting, failed, or slower than the budget.
     */
    async vector(
      typed: string,
      arrivedAt: number,
    ): Promise<Float32Array | null> {
      const embedding = start(typed);
      if (embedding === null) return null;
      const left = arrivedAt + budgetMs - now();
      if (left <= 0) return Promise.race([embedding, Promise.resolve(null)]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), left);
      });
      try {
        return await Promise.race([embedding, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type QueryVectors = ReturnType<typeof createQueryVectors>;
