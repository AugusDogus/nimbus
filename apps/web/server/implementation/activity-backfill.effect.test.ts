import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { run, Store } from "./activity-backfill";

it.effect(
  "flushes queued events before claiming the cutoff and stops after a committed batch",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const store: Store["Service"] = {
        marker: Effect.succeed(null),
        flush: Effect.sync(() => {
          calls.push("flush");
        }),
        claim: () =>
          Effect.sync(() => {
            calls.push("claim");
            return {
              cutoff: 100,
              idOffset: 4,
              nextAuditId: 2,
              finishedAt: null,
            };
          }),
        snapshot: (cutoff) =>
          Effect.succeed({
            cutoff,
            audit: [1, 2, 3].map((id) => ({
              id,
              at: id,
              actorId: "user",
              actorType: "user",
              actorLabel: "User",
              targetId: "file",
              targetLabel: null,
              action: "version.restored",
              details: null,
            })),
            accounts: new Map(),
            groups: new Set(),
            versions: [],
            identityEvents: [],
            trash: [],
            shares: [],
            grants: [],
          }),
        writable: () => true,
        pause: Effect.void,
        write: (_root, _marker, batch, next) =>
          Effect.sync(() => {
            calls.push(`write ${batch[0]?.auditId} resume ${next}`);
            return { written: batch.length, missing: 0 };
          }),
        finish: () => Effect.die("a stopped run must stay resumable"),
      };
      const result = yield* run({
        dataRoot: "drive",
        batchSize: 1,
        shouldStop: () => calls.length === 3,
      }).pipe(Effect.provideService(Store, store));
      expect(result).toEqual({ kind: "stopped" });
      expect(calls).toEqual(["flush", "claim", "write 2 resume 3"]);
    }),
);
