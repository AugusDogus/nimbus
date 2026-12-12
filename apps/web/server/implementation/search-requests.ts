import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { SearchFailure, type Reply, type Request } from "../contracts/search";
import { RateLimiter, type RateLimitRule } from "../rate-limit";
import type { SearchInbound } from "../search-protocol";

type Port = { postMessage: (message: SearchInbound) => void };
type Pending = (result: Effect.Effect<Reply, SearchFailure>) => void;

type Limits = {
  readonly perCaller: number;
  readonly total: number;
  readonly rate: RateLimitRule;
};

const cancelled = new SearchFailure({
  code: "CLIENT_CLOSED_REQUEST",
  message: "The search was cancelled because a newer one replaced it.",
});

export function make(limits: Limits) {
  const rate = RateLimiter.create(limits.rate);
  const inFlight = new Map<string, number>();
  const pending = new Map<number, Pending>();
  let searching = 0;
  let nextId = 1;

  function refusal(caller: string, now: number) {
    if ((inFlight.get(caller) ?? 0) >= limits.perCaller)
      return `You already have ${limits.perCaller} searches running. Nothing was searched; wait for one to finish and try again.`;
    if (searching >= limits.total)
      return "Search is busy with other people's searches right now. Nothing was searched; try again in a few seconds.";
    const decision = rate.consume(caller, now);
    return decision.allowed
      ? null
      : `Too many searches. Nothing was searched; try again in ${RateLimiter.seconds(decision.retryAfterSeconds)}.`;
  }

  const submit = Effect.fn("SearchRequests.submit")(function* <A>(
    port: Effect.Effect<Port, SearchFailure>,
    spec: {
      readonly caller?: string;
      readonly signal?: AbortSignal;
      readonly duration: number;
      readonly timeout: string;
      readonly message: (id: number, deadline: number) => Request;
      readonly read: (reply: Reply) => A | undefined;
    },
  ) {
    const { caller, signal } = spec;
    if (signal?.aborted) return yield* cancelled;
    const now = yield* Clock.currentTimeMillis;
    if (caller !== undefined) {
      const message = refusal(caller, now);
      if (message !== null)
        return yield* new SearchFailure({ code: "TOO_MANY_REQUESTS", message });
    }
    const worker = yield* port;
    const id = nextId++;
    const result = Deferred.makeUnsafe<Reply, SearchFailure>();
    const release = () => {
      if (!pending.delete(id)) return false;
      signal?.removeEventListener("abort", abort);
      if (caller !== undefined) {
        searching--;
        const left = (inFlight.get(caller) ?? 1) - 1;
        if (left === 0) inFlight.delete(caller);
        else inFlight.set(caller, left);
      }
      return true;
    };
    const finish: Pending = (reply) => {
      if (release()) Deferred.doneUnsafe(result, reply);
    };
    let aborted = false;
    const abort = () => {
      aborted = true;
      finish(cancelled);
    };
    const send = Effect.try({
      try: () => worker.postMessage(spec.message(id, now + spec.duration)),
      catch: (cause) =>
        new SearchFailure({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "The search worker could not receive the request. Your files are unaffected. Try again.",
          cause,
        }),
    });
    const wait = Deferred.await(result).pipe(
      Effect.timeoutOrElse({
        duration: spec.duration,
        orElse: () =>
          new SearchFailure({ code: "TIMEOUT", message: spec.timeout }),
      }),
    );
    const register = Effect.sync(() => {
      pending.set(id, finish);
      if (caller !== undefined) {
        searching++;
        inFlight.set(caller, (inFlight.get(caller) ?? 0) + 1);
      }
      signal?.addEventListener("abort", abort, { once: true });
    });
    const dispatch = Effect.andThen(register, send).pipe(
      Effect.tapError(() => Effect.sync(release)),
    );
    const reply = yield* Effect.acquireUseRelease(
      dispatch,
      () => wait,
      () =>
        Effect.suspend(() => {
          const abandoned = release();
          if (caller === undefined || !(abandoned || aborted))
            return Effect.void;
          return Effect.try({
            try: () => worker.postMessage({ type: "cancel", id }),
            catch: (cause) =>
              new SearchFailure({
                code: "INTERNAL_SERVER_ERROR",
                message:
                  "The search worker could not receive the cancellation.",
                cause,
              }),
          }).pipe(Effect.ignore({ log: "Debug" }));
        }),
    );
    if (reply.type === "error")
      return yield* new SearchFailure({
        code: "INTERNAL_SERVER_ERROR",
        message: `Search failed inside the index: ${reply.message}. Your files are unaffected; try again.`,
      });
    const value = spec.read(reply);
    if (value === undefined)
      return yield* new SearchFailure({
        code: "INTERNAL_SERVER_ERROR",
        message:
          "The search worker returned an unexpected reply. Your files are unaffected. Try again.",
      });
    return value;
  });

  return {
    submit,
    answer: (reply: Reply) => pending.get(reply.id)?.(Effect.succeed(reply)),
    close: (failure: SearchFailure) => {
      for (const finish of pending.values()) finish(failure);
    },
  };
}
