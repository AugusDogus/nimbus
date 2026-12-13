import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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

type QueryHost = Omit<QueryVectorsOptions, "embed"> & {
  embed: (text: string) => Effect.Effect<Embedded<Float32Array>>;
};

export function openQueryVectors({
  embed,
  budgetMs = 400,
  cacheSize = 64,
  restMs = 60_000,
  now = () => Date.now(),
  failed = () => {},
}: QueryHost) {
  let restingUntil = 0;
  const lookup = Effect.fn("QueryVectors.lookup")(function* (text: string) {
    if (now() < restingUntil) return null;
    const result = yield* embed(text);
    if (result.type === "done") return result.value;
    restingUntil = now() + restMs;
    failed(result.message);
    return null;
  });

  const known = Effect.runSync(
    Cache.makeWith(lookup, {
      capacity: cacheSize,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null
          ? Duration.infinity
          : Duration.zero,
    }),
  );

  const get = (typed: string) => {
    const text = typed.trim().slice(0, MAX_CHARS);
    return text === "" ? Effect.succeed(null) : Cache.get(known, text);
  };

  const vector = Effect.fn("QueryVectors.vector")(function* (
    typed: string,
    arrivedAt: number,
  ) {
    // The lookup belongs to the worker. A search deadline only ends its own wait.
    const lookup = yield* Effect.forkDetach(get(typed), {
      startImmediately: true,
    });
    const ready = lookup.pollUnsafe();
    if (ready) return yield* ready;
    const left = arrivedAt + budgetMs - now();
    if (left <= 0) return null;
    return yield* Fiber.join(lookup).pipe(
      Effect.timeoutOrElse({
        duration: left,
        orElse: () => Effect.succeed(null),
      }),
    );
  });

  return {
    start: (typed: string) => void Effect.runFork(get(typed)),
    vector,
  };
}

export function createQueryVectors({ embed, ...options }: QueryVectorsOptions) {
  const queries = openQueryVectors({
    ...options,
    embed: (text) => Effect.promise(() => embed(text)),
  });
  return {
    start: queries.start,
    vector: (typed: string, arrivedAt: number) =>
      Effect.runPromise(queries.vector(typed, arrivedAt)),
  };
}

export type QueryVectors = ReturnType<typeof createQueryVectors>;
