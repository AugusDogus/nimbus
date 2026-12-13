import * as Effect from "effect/Effect";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import type { Reservation } from "../mcp/upload-claims";

export const MAX_RUNNING_PER_LINK = 16;

type RecordClaim = {
  reserve: () => Reservation;
  commit: () => void;
  release: () => void;
};

export function makeAdmission() {
  const running = new Map<string, number>();
  const acquire = (nonce: string, record: RecordClaim) =>
    check("reserve MCP upload", () => {
      const count = running.get(nonce) ?? 0;
      if (count >= MAX_RUNNING_PER_LINK) return { kind: "busy" } as const;
      const result = record.reserve();
      if (result.kind !== "reserved") return result;
      running.set(nonce, count + 1);
      let settled = false;
      const commit = () =>
        check("commit MCP upload claim", () => {
          // external: A failed SQLite update leaves a reservation for server-exit recovery.
          settled = true;
          record.commit();
        });
      const release = () =>
        check("release MCP upload claim", () => {
          const left = (running.get(nonce) ?? 1) - 1;
          if (left > 0) running.set(nonce, left);
          else running.delete(nonce);
          if (!settled) record.release();
        });
      return { kind: "reserved", commit, release } as const;
    });
  return Effect.fn("McpUpload.withClaim")(function* <A, E, R>(
    nonce: string,
    record: RecordClaim,
    use: (
      claim:
        | Exclude<Reservation, { kind: "reserved" }>
        | { kind: "busy" }
        | { kind: "reserved"; commit: () => Effect.Effect<void, DriveFailure> },
    ) => Effect.Effect<A, E, R>,
  ) {
    return yield* Effect.acquireUseRelease(
      acquire(nonce, record),
      use,
      (claim) => (claim.kind === "reserved" ? claim.release() : Effect.void),
    );
  });
}
