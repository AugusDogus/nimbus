import * as Effect from "effect/Effect";
import { FileKind } from "../lib/file-kind";
import { view, type Authorization } from "./implementation/preview-views";
import { previewRoute } from "./preview-route";
import { videoEncoder, videoSegment } from "./video-encoder";

const headers = {
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const refuse = (status: number, error: string) =>
  Response.json({ error }, { status, headers });
const changed = () => refuse(409, "The video changed. Reopen its preview.");

const segment = Effect.fn("Video.preview")(function* (
  request: Request,
  authorize: Authorization,
) {
  const url = new URL(request.url);
  const authorized = yield* authorize(url);
  if (authorized instanceof Response) return authorized;
  const part = url.searchParams.get("part") ?? "";
  const expected = url.searchParams.get("v");
  return yield* view(
    request,
    authorized,
    () => {
      if (!/^(0|[1-9]\d{0,4})$/.test(part))
        return refuse(400, "Invalid video segment.");
      const kind = FileKind.of(authorized.relative);
      if (
        kind.type !== "video" &&
        !(
          kind.type === "unplayable" &&
          kind.media === "video" &&
          !/\.swf$/i.test(authorized.relative)
        )
      )
        return refuse(415, "Choose a video to play.");
      return null;
    },
    ({ file, version }) => {
      if (expected !== null && expected !== version) return changed();
      const ffmpeg = videoEncoder();
      if (!ffmpeg) return refuse(501, "This server cannot convert videos.");
      const videoHeaders = {
        ...headers,
        "Content-Type": "video/mp4",
        "X-Nimbus-Version": version,
      };
      if (request.method === "HEAD")
        return new Response(null, { headers: videoHeaders });
      return videoSegment(
        ffmpeg,
        file,
        Number(part),
        expected === null,
        request.signal,
      ).pipe(
        Effect.map((result) => {
          if (result === "changed") return changed();
          if (!result) return refuse(422, "Cannot determine the video length.");
          const output = new Headers(videoHeaders);
          if (result.duration)
            output.set("X-Nimbus-Duration", String(result.duration));
          return new Response(new Uint8Array(result.bytes), {
            headers: output,
          });
        }),
        Effect.catchIf(
          (error) =>
            !request.signal.aborted &&
            (error.operation === "encode video segment" ||
              error.operation === "read video duration"),
          () =>
            Effect.succeed(
              refuse(
                422,
                "This video could not be converted. Try opening the original.",
              ),
            ),
        ),
      );
    },
    refuse,
  );
});

export const VideoRoute = previewRoute(segment);
