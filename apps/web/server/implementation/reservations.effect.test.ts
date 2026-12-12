import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { reservationLifetimeMs } from "@nimbus/api/file-request";
import { CapacityUnavailable } from "@nimbus/api/filesystem-capacity";
import { Reservations, reserve } from "./reservations";

const upload = {
  id: "upload",
  requestId: "link",
  uploaderHash: "browser",
  size: 8,
};
const limits = {
  maxFileBytes: 8,
  maxActive: 20,
  staging: "/drive",
  destination: "/drive/mount",
};

it.effect(
  "reserves against the tighter free-space floor and preserves the store refusal",
  () =>
    Effect.gen(function* () {
      const denied = yield* reserve(upload, limits).pipe(
        Effect.provideService(Reservations, {
          capacity: (path) =>
            Effect.succeed(
              path === limits.staging
                ? { totalBytes: 4 * 1024 ** 3, availableBytes: 1024 ** 3 + 9 }
                : {
                    totalBytes: 40 * 1024 ** 3,
                    availableBytes: 2 * 1024 ** 3 + 7,
                  },
            ),
          reserve: (entry, options) => {
            expect(entry).toEqual({ ...upload, createdAt: 0 });
            expect(options).toEqual({
              activeSince: -reservationLifetimeMs,
              maxActive: 20,
              maxPendingBytes: 7,
            });
            return Effect.succeed({ kind: "no-space" });
          },
        }),
        Effect.flip,
      );
      expect(denied).toMatchObject({ reason: "no-space" });
    }),
);

it.effect(
  "checks link quotas even when neither disk reports its capacity",
  () =>
    Effect.gen(function* () {
      const denied = yield* reserve(upload, limits).pipe(
        Effect.provideService(Reservations, {
          capacity: () => new CapacityUnavailable({ cause: "unsupported" }),
          reserve: (_, options) => {
            expect(options.maxPendingBytes).toBeNull();
            return Effect.succeed({ kind: "byte-limit" });
          },
        }),
        Effect.flip,
      );
      expect(denied).toMatchObject({ reason: "byte-limit" });
    }),
);

it.effect(
  "refuses missing and oversized lengths before reading either disk",
  () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const host: Reservations["Service"] = {
        capacity: (path) => {
          reads.push(path);
          return Effect.succeed(null);
        },
        reserve: () => Effect.succeed({ kind: "reserved" }),
      };
      const attempt = (size: number | undefined) =>
        reserve({ ...upload, size }, limits).pipe(
          Effect.provideService(Reservations, host),
          Effect.flip,
        );
      expect(yield* attempt(undefined)).toMatchObject({ reason: "undeclared" });
      expect(yield* attempt(9)).toMatchObject({ reason: "oversize" });
      expect(reads).toEqual([]);
    }),
);
