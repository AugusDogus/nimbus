import * as Effect from "effect/Effect";
import { resolve } from "@nimbus/api/drive-runtime";
import { serveFileEffect, serveZipEffect } from "@/server/file-response";
import {
  requestAccess,
  requestAccessEffect,
  serveHttp,
} from "@/server/http-files";

const download = Effect.fn("Downloads.get")(function* (request: Request) {
  const url = new URL(request.url);
  const target = yield* resolve(url.searchParams.get("path") ?? "");
  const access = yield* requestAccessEffect(request);
  return url.searchParams.get("zip") === "1"
    ? yield* serveZipEffect(
        target.relative,
        () => requestAccess(request),
        request.method === "HEAD",
      )
    : yield* serveFileEffect(
        request,
        target.relative,
        access,
        url.searchParams.get("preview") === "1",
      );
});

export const GET = (request: Request) => serveHttp(download(request));
export const HEAD = GET;
