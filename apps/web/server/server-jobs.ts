import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { recordAudit } from "@nimbus/api/audit";
import { getDataRoot } from "@nimbus/api/data-root";
import { check } from "@nimbus/api/drive-runtime";
import { PendingChanges } from "@nimbus/api/pending-changes";
import { ActivityBackfill } from "./activity-backfill";
import { purgeAuditEventsEffect } from "./audit-log";
import { backups } from "./backup";
import { client, db } from "./db";
import { EventLoopStalls } from "./event-loop-stalls";
import { FileActivityStore } from "./file-activity-store";
import type { Recovery } from "./implementation/server-lifecycle";
import { cleanExpiredDataEffect } from "./maintenance";
import { UploadClaims } from "./mcp/upload-claims";
import { driveStore } from "./services";
import type { Supervision } from "./supervisor/supervision";

const backup = Effect.fn("Server.backup")(function* () {
  const file = yield* EventLoopStalls.trackEffect(
    "daily backup check",
    backups().runIfDueEffect(),
  );
  if (file)
    recordAudit({
      action: "backup.created",
      actor: { type: "system" },
      target: { type: "backup", id: file.name },
      details: { size: file.size, scheduled: true },
    });
});

export const cleanup = Effect.fn("Server.cleanup")(function* (
  retentionDays: number,
) {
  const cutoff = (yield* Clock.currentTimeMillis) - retentionDays * 86_400_000;
  const jobs = [
    EventLoopStalls.trackEffect(
      "retention cleanup",
      cleanExpiredDataEffect(driveStore, getDataRoot()),
    ),
    EventLoopStalls.trackEffect(
      "audit log purge",
      purgeAuditEventsEffect(db, retentionDays),
    ),
    EventLoopStalls.trackEffect(
      "file activity purge",
      FileActivityStore.purgeEffect(db, cutoff),
    ),
  ];
  yield* Effect.forEach(
    jobs,
    (job) =>
      Effect.catch(job, (error) =>
        Console.error(
          "Nimbus retention cleanup failed. Remaining items will be retried in one hour.",
          error.cause,
        ),
      ),
    { concurrency: "unbounded", discard: true },
  );
  yield* backup().pipe(
    Effect.catch((error) =>
      Console.error(
        "Nimbus daily database backup failed. The database and earlier backups are unchanged; it will be retried in one hour.",
        error.cause,
      ),
    ),
  );
});

export const backfill = Effect.fn("Server.backfill")(
  function* (shouldStop: () => boolean) {
    const outcome = yield* EventLoopStalls.trackEffect(
      "file history backfill",
      ActivityBackfill.runEffect(client, {
        dataRoot: getDataRoot(),
        shouldStop,
      }),
    );
    if (outcome.kind !== "finished") return;
    const skipped = Object.entries(outcome.skipped)
      .map(([reason, count]) => `${count} ${reason}`)
      .join(", ");
    if (outcome.written > 0 || skipped)
      yield* Console.info(
        `Nimbus read ${outcome.written} earlier file history events from the audit log in ${outcome.ms} ms.${skipped ? ` Left out, as the item each was about could not be told for sure: ${skipped}.` : ""}`,
      );
  },
  Effect.catch((error) =>
    Console.error(
      "Nimbus could not read earlier file history from the audit log. History recorded since is unaffected; it is retried at the next start, after the events already read.",
      error.cause,
    ),
  ),
);

export const reportRecovery = (
  one: Parameters<typeof PendingChanges.describe>[0],
) =>
  (one.outcome === "unclear" ? Console.warn : Console.info)(
    PendingChanges.describe(one),
  );

/** Keep only the failed grants fenced. Unfinished recovery goes to the next active server. */
export const recover = Effect.fn("Server.recover")(function* (
  supervision: Supervision,
  message: Recovery,
) {
  if (supervision.kind !== "supervised") return;
  const { send } = supervision;
  const fence = new Map(message.fence.map((held) => [held.grant, held]));
  const pass = Effect.fn("Server.settleChanges")(function* () {
    yield* check("settle interrupted MCP uploads", () =>
      UploadClaims.settleOwnedBy(db, message.owner),
    );
    const { recovered, failed } = yield* PendingChanges.recoverOwnedEffect(
      driveStore,
      getDataRoot(),
      message.owner,
      [...fence.values()],
      (grant) => {
        send({ kind: "fence-release", id: message.id, grant });
        fence.delete(grant);
      },
    );
    for (const one of recovered) yield* reportRecovery(one);
    for (const one of failed)
      yield* Console.error(
        `Nimbus could not settle a change server process ${message.owner} left unfinished at ${one.path}, so ${one.path} stays locked against changes until it can; it tries again in 10 seconds. Check that Nimbus can read and write it (permissions, a disk or mount that went away), then wait for the next try.`,
        one.error,
      );
    return failed.length === 0;
  });

  yield* EventLoopStalls.trackEffect(
    "settling of an exited server's unfinished changes",
    pass().pipe(
      Effect.uninterruptible,
      Effect.catch((error) =>
        Console.error(
          `Nimbus could not read or settle what server process ${message.owner} left unfinished, so the items involved stay locked; it tries again in 10 seconds. Check that the database is writable.`,
          error.cause,
        ).pipe(Effect.as(false)),
      ),
      Effect.repeat({
        until: (settled) => settled,
        schedule: Schedule.spaced("10 seconds"),
      }),
    ),
  );
  send({ kind: "recovered", id: message.id });
});
