import {
  recordAudit,
  type AuditActor,
  type AuditAction,
} from "@nimbus/api/audit";
import type { HandoverEvent } from "../supervisor/handover-stream";
import type { UpdateChannel } from "../supervisor/supervision";
import { UpdateRequests } from "../updates/update-requests";

/** Start an install or rollback, streaming its events, and record how it ended. */
function respond(
  channel: UpdateChannel,
  kind: "install" | "rollback",
  actor: AuditActor,
) {
  const encoder = new TextEncoder();
  let open = true;
  // The supervisor goes on without whoever asked, so the outcome is recorded either way.
  const recorded = Promise.withResolvers<void>();
  UpdateRequests.record(recorded.promise);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const line = (event: HandoverEvent) => {
        if (open)
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      const done = await channel.act({ kind }, line);
      const outcome: HandoverEvent = done ?? {
        kind: "done",
        ok: false,
        error: {
          kind: "update-failed",
          message:
            "The supervisor went away before it said how this ended. Reload the page to see what runs now.",
        },
      };
      if (!done) line(outcome);
      if (outcome.kind === "done") {
        const action: AuditAction =
          kind === "install"
            ? outcome.ok
              ? "update.installed"
              : "update.install_failed"
            : outcome.ok
              ? "update.rolled_back"
              : "update.rollback_failed";
        if (outcome.ok || outcome.error.kind !== "busy")
          recordAudit({
            action,
            actor,
            target: {
              type: "release",
              id: outcome.ok ? outcome.report.to : "unchanged",
            },
            details: outcome.ok
              ? { from: outcome.report.from, to: outcome.report.to }
              : { message: outcome.error.message.slice(0, 500) },
          });
      }
      recorded.resolve();
      if (open) controller.close();
      open = false;
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store",
    },
  });
}

export const UpdateHandover = { respond } as const;
