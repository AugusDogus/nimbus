import {
  auditUser,
  recordAudit,
  type AuditActor,
  type AuditAction,
} from "@nimbus/api/audit";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { io } from "@nimbus/api/drive-runtime";
import { decodeUpdateAction } from "../contracts/updates";
import type { UpdateChannel } from "../supervisor/supervision";
import { allowedOrigins } from "@/lib/auth";
import { requestAdminEffect, serveHttp } from "@/server/http-files";
import { RequestOrigin } from "@/server/request-origin";
import { UpdateRequests } from "@/server/updates/update-requests";
import type { HandoverEvent } from "@/server/supervisor/handover-stream";

const noStore = { "Cache-Control": "no-store" };

const unavailable = (error: string) =>
  Response.json({ error }, { status: 503, headers: noStore });

const get = Effect.fn("UpdateRequests.get")(function* (request: Request) {
  yield* requestAdminEffect(request);
  const channel = UpdateRequests.channel();
  if (!channel) return unavailable(UpdateRequests.standalone);
  const answer = yield* io("read update status", () =>
    channel.ask({ kind: "status" }),
  );
  return answer.ok
    ? Response.json({ panel: answer.panel }, { headers: noStore })
    : unavailable(answer.message);
});

const post = Effect.fn("UpdateRequests.post")(function* (request: Request) {
  // external: SameSite=Lax session cookies require an origin check on this POST.
  if (!RequestOrigin.fromNimbus(request, allowedOrigins))
    return Response.json(
      {
        error:
          "This request did not come from Nimbus Settings, so nothing was changed. Use Updates in Settings, Administration.",
      },
      { status: 403, headers: noStore },
    );

  const access = yield* requestAdminEffect(request);
  const parsed = yield* Effect.result(
    io("read update action", () => request.json()).pipe(
      Effect.flatMap(decodeUpdateAction),
    ),
  );
  if (Result.isFailure(parsed))
    return Response.json(
      {
        error:
          "The request was not one Updates sends, so nothing was changed. Reload the page and try again.",
      },
      { status: 400, headers: noStore },
    );
  const channel = UpdateRequests.channel();
  if (!channel) return unavailable(UpdateRequests.standalone);
  const asked = parsed.success;
  const actor = auditUser(access.user);
  if (asked.action === "check" || asked.action === "schedule") {
    const answer = yield* io("request update settings", () =>
      channel.ask(
        asked.action === "check"
          ? { kind: "check" }
          : { kind: "schedule", mode: asked.mode, hour: asked.hour },
      ),
    );
    if (answer.ok && asked.action === "schedule")
      recordAudit({
        action: "setting.changed",
        actor,
        target: { type: "setting", id: "updates.schedule" },
        details: { mode: asked.mode, hour: asked.hour },
      });
    return answer.ok
      ? Response.json({ panel: answer.panel }, { headers: noStore })
      : Response.json(
          { error: answer.message },
          { status: 409, headers: noStore },
        );
  }
  return handover(channel, asked.action, actor);
});

function handover(
  channel: UpdateChannel,
  kind: "install" | "rollback",
  actor: AuditActor,
) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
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
      open = false;
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson", ...noStore },
  });
}

export const GET = (request: Request) => serveHttp(get(request));
export const POST = (request: Request) => serveHttp(post(request));
