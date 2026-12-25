import { auditUser, recordAudit } from "@nimbus/api/audit";
import * as Effect from "effect/Effect";
import { check, io, DriveRefusal } from "@nimbus/api/drive-runtime";
import { Backup } from "./backup";

/** Sends the backup `name` in `directory` to `user`, an administrator the caller checked. */
export const downloadBackup = Effect.fn("Backups.send")(function* (
  request: Request,
  user: Parameters<typeof auditUser>[0],
  directory: string,
  name: string,
) {
  const location = yield* check("locate backup", () =>
    Backup.file(directory, name),
  );
  const file = location ? Bun.file(location) : null;
  if (!file || !(yield* io("check backup", () => file.exists())))
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message:
        "That backup no longer exists. Refresh the list; older backups are removed as new ones are made.",
    });
  // A HEAD sends the headers alone, so no copy of the database left the server.
  if (request.method !== "HEAD")
    recordAudit({
      action: "backup.downloaded",
      actor: auditUser(user),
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
