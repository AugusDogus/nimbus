import * as Effect from "effect/Effect";
import { DriveRoot } from "@nimbus/api/drive-root";
import { check, existing } from "@nimbus/api/drive-runtime";
import { servePreview } from "./preview-route";
import { DeadShareMessage } from "./dead-share-message";
import type { Authorization } from "./implementation/preview-views";
import { FileKind } from "@/lib/file-kind";
import { hasThumbnail } from "@/lib/thumbnail-kind";
import { thumbnailer } from "@/server/thumbnail-service";
import { thumbnailTag } from "@/server/thumbnails";

// external: Browsers must revalidate cached thumbnails so every request checks permission.
const cacheHeaders = (etag: string) => ({
  ETag: etag,
  "Cache-Control": "private, no-cache",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
});

const thumbnail = Effect.fn("ThumbnailRoute.thumbnail")(function* (
  request: Request,
  authorize: Authorization,
) {
  const url = new URL(request.url);
  const authorized = yield* authorize(url);
  if (authorized instanceof Response) return authorized;
  const { access, relative, share } = authorized;
  const held = authorized.share === null ? null : authorized.held;
  const gone = () =>
    Response.json(
      { error: DeadShareMessage.unknown },
      { status: 404, headers: { "Cache-Control": "private, no-store" } },
    );
  yield* check("authorize thumbnail", () => access.require(relative, "read"));
  const audioCover = share === null && url.searchParams.get("cover") === "1";
  const entry = yield* existing(relative);
  const name = DriveRoot.nameOf(entry.relative);
  const kind = FileKind.of(name);
  if (
    !entry.stats.isFile() ||
    !(hasThumbnail(name) || (audioCover && kind.type === "audio"))
  )
    return new Response(null, { status: 415 });
  const source = {
    absolute: entry.absolute,
    relative: entry.relative,
    size: entry.stats.size,
    mtimeMs: entry.stats.mtimeMs,
    kind,
  };
  const etag = `"${thumbnailTag(source)}"`;
  if (request.headers.get("if-none-match") === etag)
    return held && !(yield* held)
      ? gone()
      : new Response(null, { status: 304, headers: cacheHeaders(etag) });
  const service = yield* check("load thumbnail service", thumbnailer);
  const result = yield* service.getEffect(source, request.signal);
  if (held && !(yield* held)) return gone();
  if (result.type === "unavailable")
    return new Response(null, {
      status: 404,
      headers: { "Cache-Control": "private, no-store" },
    });
  return new Response(new Uint8Array(result.body), {
    headers: { ...cacheHeaders(etag), "Content-Type": "image/webp" },
  });
});

/** Serves a thumbnail for whoever `authorize` admits. */
export const ThumbnailRoute = {
  serve: (request: Request, authorize: Authorization) =>
    servePreview(thumbnail(request, authorize)),
} as const;
