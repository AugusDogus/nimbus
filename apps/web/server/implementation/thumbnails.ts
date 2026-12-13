import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import type {
  ThumbnailRenderFailure,
  ThumbnailResult,
} from "../contracts/thumbnail";
import { makeLimiter, untilAbort } from "./preview-jobs";

const timeoutRetryMs = 10 * 60 * 1000;
const unavailable: ThumbnailResult = { type: "unavailable" };
type Job = {
  readonly tag: string;
  readonly absolute: string;
  readonly relative: string;
  readonly render: (
    absolute: string,
  ) => Effect.Effect<Uint8Array, ThumbnailRenderFailure>;
};
type Cache = {
  readonly read: (
    filename: string,
  ) => Effect.Effect<Uint8Array | null, DriveFailure>;
  readonly timedOutAt: (
    tag: string,
  ) => Effect.Effect<number | null, DriveFailure>;
  readonly store: (
    filename: string,
    body: Uint8Array,
  ) => Effect.Effect<void, DriveFailure>;
  readonly clearTimeout: (tag: string) => Effect.Effect<void, DriveFailure>;
};

export class Thumbnails extends Context.Service<
  Thumbnails,
  {
    readonly get: (
      job: Job,
      signal: AbortSignal,
    ) => Effect.Effect<ThumbnailResult, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/thumbnails") {}

export const layer = (cache: Cache, concurrency: number, maxQueued: number) =>
  Layer.effect(
    Thumbnails,
    Effect.gen(function* () {
      const limit = makeLimiter(
        concurrency,
        maxQueued,
        "Thumbnails are still being generated for other files. They will load when you scroll back or refresh.",
      );
      const generate = Effect.fn("Thumbnails.generate")(function* ({
        tag,
        render,
        absolute,
        relative,
      }: Job) {
        const result = yield* Effect.result(render(absolute));
        if (Result.isSuccess(result)) {
          yield* cache.store(`${tag}.webp`, result.success);
          yield* cache.clearTimeout(tag);
          return { type: "ready", body: result.success } as const;
        }
        const error = result.failure;
        if (
          error.kind === "timeout" &&
          (yield* cache.timedOutAt(tag)) === null
        ) {
          yield* Effect.logWarning(
            `Nimbus ran out of time creating a thumbnail for "${relative}". It will try again in ${timeoutRetryMs / 60_000} minutes. A generic icon is shown meanwhile.`,
          );
          yield* cache.store(`${tag}.timeout`, new Uint8Array());
          return unavailable;
        }
        if (error.kind !== "missing")
          yield* Effect.logWarning(
            `Nimbus could not create a thumbnail for "${relative}". The file is unchanged. A generic icon is shown instead.`,
            error.cause,
          );
        yield* cache.store(`${tag}.failed`, new Uint8Array());
        return unavailable;
      });
      const jobs = yield* RcMap.make({
        lookup: Effect.fn("Thumbnails.lookup")(function* (job: Job) {
          const { tag } = job;
          const body = yield* cache.read(`${tag}.webp`);
          if (body !== null) return { type: "ready", body } as const;
          if ((yield* cache.read(`${tag}.failed`)) !== null) return unavailable;
          const timedOut = yield* cache.timedOutAt(tag);
          if (
            timedOut !== null &&
            (yield* Clock.currentTimeMillis) - timedOut < timeoutRetryMs
          )
            return unavailable;
          return yield* limit(generate(job));
        }),
      });
      const get = Effect.fn("Thumbnails.get")(function* (
        job: Job,
        signal: AbortSignal,
      ) {
        if (signal.aborted) return yield* untilAbort(signal);
        return yield* Effect.raceFirst(
          RcMap.get(jobs, job),
          untilAbort(signal),
        ).pipe(Effect.scoped);
      });
      return Thumbnails.of({ get });
    }),
  );
