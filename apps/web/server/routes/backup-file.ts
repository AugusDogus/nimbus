import path from "node:path";
import * as Effect from "effect/Effect";
import { io } from "@nimbus/api/drive-runtime";
import { downloadBackup } from "@/server/backup-download";
import { requestAdminEffect, serveHttp } from "@/server/http-files";
import { getConfigRoot } from "@/server/storage-paths";

type Context = { params: Promise<{ name: string }> };

const download = Effect.fn("Backups.download")(function* (
  request: Request,
  context: Context,
) {
  const access = yield* requestAdminEffect(request);
  const { name } = yield* io("read backup parameters", () => context.params);
  return yield* downloadBackup(
    request,
    access.user,
    path.join(getConfigRoot(), "backups"),
    name,
  );
});
export const GET = (request: Request, context: Context) =>
  serveHttp(download(request, context));
