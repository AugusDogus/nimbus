import { auditUser, recordAudit } from "@nimbus/api/audit";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { io } from "@nimbus/api/drive-runtime";
import { decodeUpdateAction } from "../contracts/updates";
import { allowedOrigins } from "@/lib/auth";
import { requestAdminEffect, serveHttp } from "@/server/http-files";
import { RequestOrigin } from "@/server/request-origin";
import { UpdateRequests } from "@/server/updates/update-requests";
import { UpdateHandover } from "./update-handover";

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
  return UpdateHandover.respond(channel, asked.action, actor);
});

export const GET = (request: Request) => serveHttp(get(request));
export const POST = (request: Request) => serveHttp(post(request));
