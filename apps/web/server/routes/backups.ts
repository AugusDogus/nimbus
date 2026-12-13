import * as Effect from "effect/Effect";
import { auditUser, recordAudit } from "@nimbus/api/audit";
import { check } from "@nimbus/api/drive-runtime";
import { allowedOrigins } from "@/lib/auth";
import { RequestOrigin } from "@/server/request-origin";
import { backups, Backup } from "@/server/backup";
import { requestAdminEffect, serveHttp } from "@/server/http-files";
import { getConfigRoot } from "@/server/storage-paths";
import path from "node:path";

const noStore = { "Cache-Control": "no-store" };

const list = Effect.fn("Backups.list")(function* (request: Request) {
  yield* requestAdminEffect(request);
  const directory = yield* check("locate backups", () =>
    path.join(getConfigRoot(), "backups"),
  );
  return Response.json(
    { backups: yield* Backup.listEffect(directory) },
    { headers: noStore },
  );
});

export const GET = (request: Request) => serveHttp(list(request));

const create = Effect.fn("Backups.manual")(function* (request: Request) {
  const access = yield* requestAdminEffect(request);
  return yield* backups()
    .runEffect()
    .pipe(
      Effect.map((backup) => {
        recordAudit({
          action: "backup.created",
          actor: auditUser(access.user),
          target: { type: "backup", id: backup.name },
          details: { size: backup.size },
        });
        return Response.json({ backup }, { headers: noStore });
      }),
      Effect.catchTags({
        DriveFailure: (error) =>
          Effect.as(
            Effect.logError("Nimbus database backup failed.", error.cause),
            Response.json(
              {
                error:
                  "The backup failed. The database and earlier backups are unchanged. Check the server logs for the cause, then try again.",
              },
              { status: 500, headers: noStore },
            ),
          ),
      }),
    );
});

export function POST(request: Request) {
  // The session cookie is SameSite=Lax, so check that a Nimbus page sent this.
  if (!RequestOrigin.fromNimbus(request, allowedOrigins))
    return Promise.resolve(
      Response.json(
        {
          error:
            "This request did not come from Nimbus Settings, so no backup was made. Use Back up now in Settings, Administration.",
        },
        { status: 403, headers: noStore },
      ),
    );
  return serveHttp(create(request));
}
