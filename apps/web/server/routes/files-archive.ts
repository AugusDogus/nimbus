import * as Effect from "effect/Effect";
import { check, DriveRefusal, io } from "@nimbus/api/drive-runtime";
import {
  archiveEntries,
  archiveName,
  resolveArchiveRootsEffect,
} from "@/server/routes/archive-entries";
import { allowedOrigins } from "@/lib/auth";
import { ContentDisposition } from "@/server/content-disposition";
import {
  serveHttp,
  requestAccess,
  requestAccessEffect,
} from "@/server/http-files";
import { RequestBody } from "@/server/request-body";
import { RequestOrigin } from "@/server/request-origin";
import { zipStream } from "@/server/zip-stream";

const archiveFormBytes = 16 * 1024 * 1024;

const archive = Effect.fn("Archive.download")(function* (request: Request) {
  if (!RequestOrigin.fromNimbus(request, allowedOrigins))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "Start downloads from Nimbus itself, in a current browser. Nothing was downloaded.",
    });
  const access = yield* requestAccessEffect(request);
  const limited = yield* io("read archive form", () =>
    RequestBody.buffered(request, archiveFormBytes),
  );
  if (limited.kind === "too_large") return limited.response;
  const form = yield* io("decode archive form", () =>
    limited.request.formData(),
  );
  const paths = form
    .getAll("path")
    .filter((value): value is string => typeof value === "string");
  const roots = yield* resolveArchiveRootsEffect(paths, access);
  return yield* check(
    "start ZIP download",
    () =>
      new Response(
        zipStream(
          archiveEntries(roots, () => requestAccess(request)),
          request.signal,
          `${roots.length} items`,
        ),
        {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": ContentDisposition.header(
              "attachment",
              archiveName(roots),
            ),
            "Cache-Control": "private, no-store",
          },
        },
      ),
  );
});

export const POST = (request: Request) => serveHttp(archive(request));
