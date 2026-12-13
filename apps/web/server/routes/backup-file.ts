import { auditUser, recordAudit } from "@nimbus/api/audit";
import path from "node:path";
import * as Effect from "effect/Effect";
import { check, io, DriveRefusal } from "@nimbus/api/drive-runtime";
import { Backup } from "@/server/backup";
import { requestAdminEffect, serveHttp } from "@/server/http-files";
import { getConfigRoot } from "@/server/storage-paths";

type Context = { params: Promise<{ name: string }> };

const download = Effect.fn("Backups.download")(function* (
  request: Request,
  context: Context,
) {
  const access = yield* requestAdminEffect(request);
  const { name } = yield* io("read backup parameters", () => context.params);
  const location = yield* check("locate backup", () =>
    Backup.file(path.join(getConfigRoot(), "backups"), name),
  );
  const file = location ? Bun.file(location) : null;
  if (!file || !(yield* io("check backup", () => file.exists())))
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message:
        "That backup no longer exists. Refresh the list; older backups are removed as new ones are made.",
    });
  recordAudit({
    action: "backup.downloaded",
    actor: auditUser(access.user),
    target: { type: "backup", id: name },
  });
  return new Response(file.stream(), {
    headers: {
      "Content-Type": "application/vnd.sqlite3",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Content-Length": String(file.size),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
});
export const GET = (request: Request, context: Context) =>
  serveHttp(download(request, context));
