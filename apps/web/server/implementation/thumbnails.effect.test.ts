import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";
import { layer, Thumbnails } from "./thumbnails";

it.effect(
  "a shared thumbnail stops only when the final requester leaves, without a failure marker",
  () =>
    Effect.gen(function* () {
      const thumbnails = yield* Thumbnails;
      const signal = yield* Effect.abortSignal;
      const entered = yield* Deferred.make<void>();
      const clock = requestClock();
      let starts = 0;
      let stops = 0;
      const job = {
        tag: "tag",
        relative: "photo.png",
        absolute: "/data/photo.png",
        render: Effect.fn("ThumbnailTest.render")(
          function* () {
            starts++;
            yield* Deferred.succeed(entered, undefined);
            return yield* Effect.never;
          },
          Effect.ensuring(
            Effect.sync(() => {
              stops++;
            }),
          ),
        ),
      };
      const first = yield* thumbnails.get(job, signal).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const second = yield* clock.fork(
        Effect.andThen(
          Effect.sync(clock.dispatched),
          thumbnails.get({ ...job }, signal),
        ),
      );
      yield* Fiber.interrupt(first);
      expect(starts).toBe(1);
      expect(stops).toBe(0);
      yield* Fiber.interrupt(second);
      expect(stops).toBe(1);
    }).pipe(
      Effect.provide(
        layer(
          {
            read: () => Effect.succeed(null),
            timedOutAt: () => Effect.succeed(null),
            store: () => Effect.die("abandoned renders cannot write"),
            clearTimeout: () => Effect.void,
          },
          1,
          0,
        ),
      ),
    ),
);
