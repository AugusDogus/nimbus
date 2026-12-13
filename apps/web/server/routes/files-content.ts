import * as Effect from "effect/Effect";
import { resolve } from "@nimbus/api/drive-runtime";
import { saveFileContentEffect } from "@/server/file-content";
import {
  httpDriveStore,
  requestAccessEffect,
  serveHttp,
} from "@/server/http-files";

const save = Effect.fn("FilesContent.put")(function* (request: Request) {
  const access = yield* requestAccessEffect(request);
  const target = yield* resolve(
    new URL(request.url).searchParams.get("path") ?? "",
  );
  const ifMatch = request.headers.get("if-match");
  if (!ifMatch)
    return Response.json(
      {
        error:
          "Saving requires the If-Match header with the file's ETag, so concurrent changes are not overwritten.",
      },
      { status: 428 },
    );
  if (!request.body)
    return Response.json(
      { error: "Send the file contents as the request body." },
      { status: 400 },
    );
  const saved = yield* saveFileContentEffect({
    store: httpDriveStore,
    access,
    requested: target.relative,
    ifMatch,
    body: request.body,
  });
  return Response.json(saved, {
    headers: { ETag: saved.etag, "Cache-Control": "no-store" },
  });
});

export const PUT = (request: Request) => serveHttp(save(request));
