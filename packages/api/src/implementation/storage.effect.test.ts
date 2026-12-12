import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { CapacityUnavailable, UsageUnavailable } from "../contracts/storage";
import { Storage, report } from "./storage";

it.effect("keeps the indexed usage when the host cannot report capacity", () =>
  Effect.gen(function* () {
    const summary = yield* report("/drive").pipe(
      Effect.provideService(Storage, {
        usage: Effect.succeed(42),
        capacity: () => new CapacityUnavailable({ cause: "unsupported" }),
      }),
    );
    expect(summary).toEqual({ usedBytes: 42, capacity: null });
  }),
);

it.effect(
  "preserves a failed index read instead of reporting an empty drive",
  () =>
    Effect.gen(function* () {
      const failure = new UsageUnavailable({ cause: "index offline" });
      const error = yield* report("/drive").pipe(
        Effect.provideService(Storage, {
          usage: failure,
          capacity: () =>
            Effect.succeed({ totalBytes: 100, availableBytes: 70 }),
        }),
        Effect.flip,
      );
      expect(error).toBe(failure);
    }),
);
