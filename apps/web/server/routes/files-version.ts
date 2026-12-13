import * as DateTime from "effect/DateTime";
import path from "node:path";
import * as Effect from "effect/Effect";
import { getDataRoot } from "@nimbus/api/data-root";
import { FileVersions } from "@nimbus/api/file-versions";
import { DriveRefusal, io, readableFile } from "@nimbus/api/drive-runtime";
import { serveStoredFile } from "@/server/file-response";
import {
  httpDriveStore,
  requestAccessEffect,
  serveHttp,
} from "@/server/http-files";

/** Download a previous version of a file the caller can read. */
const download = Effect.fn("Versions.download")(function* (request: Request) {
  const access = yield* requestAccessEffect(request);
  const url = new URL(request.url);
  const target = yield* readableFile(
    access,
    url.searchParams.get("path") ?? "",
  );
  const found = yield* FileVersions.findEffect(
    httpDriveStore.versions,
    target.relative,
    url.searchParams.get("id") ?? "",
  );
  if (!found)
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message: "That version no longer exists. Refresh the version list.",
    });
  const ext = path.extname(found.version.name);
  const stamp = DateTime.formatIso(
    DateTime.makeUnsafe(found.version.modifiedAt),
  )
    .slice(0, 19)
    .replaceAll(":", "-");
  const name = `${path.basename(found.version.name, ext)} (${stamp})${ext}`;
  return yield* io("stream previous version", () =>
    serveStoredFile(request, found.payload(getDataRoot()), name),
  );
});
export const GET = (request: Request) => serveHttp(download(request));
