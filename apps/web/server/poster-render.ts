import * as Effect from "effect/Effect";
import { io, check, DriveFailure } from "@nimbus/api/drive-runtime";
import { makeLimiter } from "./implementation/preview-jobs";
import { previewPromise } from "./preview-runtime";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { TRPCError } from "@trpc/server";
import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import { FileKind } from "@/lib/file-kind";
import { hasThumbnail } from "@/lib/thumbnail-kind";
import { FileVersion } from "./file-version";
import {
  PdfChanged,
  PdfRender,
  PdfRenderEffects,
  PdfRenderFailed,
  PdfRenderUnavailable,
} from "./pdf-render";
import { paddedSize, videoFrame } from "./thumbnail-renderers";
import { ThumbnailDecoders } from "./thumbnail-decoders";
import type { DecodeRequest } from "./thumbnail-frames";
import {
  decodeError,
  MAX_INPUT_PIXELS,
  THUMBNAIL_SIZE,
  ThumbnailTimeout,
} from "./thumbnails";

/**
 * Posters: one still JPEG per file version, drawn by the thumbnail decoders (bounded FFmpeg and
 * Poppler subprocesses, sharp in decoder processes) from a descriptor opened without following
 * symlinks. A poster fits inside `POSTER_MAX` and is never larger than its source; smaller posters are
 * scaled from it. Callers authorize the file first: a render takes a decoder slot.
 */
export type PosterSource = "video" | "pdf" | "image";

export type Dimensions = { width: number; height: number };

/** The largest poster. Wide enough for a large screen; tall enough for a portrait page. */
export const POSTER_MAX: Dimensions = { width: 1920, height: 3840 };

export const POSTER_QUALITY = 80;

export type PosterMaster = {
  /** The largest poster, as a JPEG. */
  jpeg: Uint8Array<ArrayBuffer>;
  /** Its size. */
  size: Dimensions;
  /**
   * The source's own size: a video frame's display size, an image's size once its EXIF
   * orientation applies, a document page's size in points.
   */
  source: Dimensions;
};

export type PosterRenderResult =
  | { kind: "ready"; master: PosterMaster }
  /** The decoder refused the file or produced nothing usable; `cause` is for the log. */
  | { kind: "failed"; cause: unknown }
  | { kind: "timed_out" }
  /** Every decoder slot is taken and the queue is full. */
  | { kind: "busy" }
  /** The file was written while it was drawn, so the output may mix two versions. */
  | { kind: "changed" }
  /** This server lacks the decoder. */
  | { kind: "unavailable" }
  /** `signal` aborted: everyone who asked for it left. */
  | { kind: "cancelled" };

/** Linux names each open descriptor under /proc, where a child process can open it too. */
const descriptorPaths = existsSync("/proc/self/fd");

let tools: { ffmpeg: string | null; limited: boolean } | null = null;
const installed = () => {
  tools ??= {
    ffmpeg: Bun.which("ffmpeg"),
    limited: Bun.which("prlimit") !== null,
  };
  return tools;
};

/** What a poster of the file named `name` is drawn from, or null when it has none. */
function sourceOf(name: string): PosterSource | null {
  if (!hasThumbnail(name)) return null;
  const { type } = FileKind.of(name);
  return type === "video" || type === "pdf" || type === "image" ? type : null;
}

/** Whether this server can draw posters from `source` at all. Never touches a file. */
function available(source: PosterSource) {
  if (!descriptorPaths) return false;
  if (source === "pdf") return PdfRender.available();
  if (source === "video")
    return installed().ffmpeg !== null && installed().limited;
  return true;
}

// Each render is one decoder process at a time; a few at once leave cores free.
const concurrency = Math.max(
  1,
  Math.min(4, Math.floor(availableParallelism() / 2)),
);
const limit = makeLimiter(
  concurrency,
  256,
  "Nimbus is drawing many posters right now.",
);

/** Seconds into a video its poster is taken from, in order: a few seconds in, then nearer the start. */
const VIDEO_OFFSETS = [3, 1, 0] as const;

/**
 * The frame at its display size (square pixels), shrunk to fit one pixel past `POSTER_MAX` so a
 * frame that had to shrink can be told from one that did not. Made opaque, then given one
 * transparent column on the right: the raw output has no header, and that column marks where
 * each row ends.
 */
const masterFilter = [
  "scale=w='round(iw*sar)':h=ih",
  "setsar=1",
  `scale=w='min(${POSTER_MAX.width + 1},iw)':h='min(${POSTER_MAX.height + 1},ih)':force_original_aspect_ratio=decrease`,
  "format=rgb24",
  "format=rgba",
  "pad=w=iw+1:h=ih:x=0:y=0:color=black@0",
].join(",");
const masterBytes = (POSTER_MAX.width + 2) * (POSTER_MAX.height + 1) * 4;

/** The frame's display width alone, as one row. Wider sources are refused. */
const widthFilter = "scale=w='round(iw*sar)':h=1";
const widthBytes = 65_536 * 4;

const fits = (size: Dimensions) =>
  size.width <= POSTER_MAX.width && size.height <= POSTER_MAX.height;

const invalidPoster = (message: string) =>
  new DriveFailure({ operation: "draw poster", cause: new Error(message) });

const videoMaster = Effect.fn("PosterRender.videoMaster")(function* (
  ffmpeg: string,
  file: string,
  signal: AbortSignal,
) {
  for (const seconds of VIDEO_OFFSETS) {
    const raw = yield* io("read poster frame", () =>
      videoFrame(ffmpeg, file, seconds, masterFilter, masterBytes, signal),
    );
    // Shorter than `seconds`: try nearer the start.
    if (raw.byteLength === 0) continue;
    const frame = paddedSize(raw);
    if (!frame)
      return yield* invalidPoster(
        `FFmpeg produced ${raw.byteLength} bytes of no frame size.`,
      );
    let source = frame;
    if (!fits(frame)) {
      // Shrunk to fit: the display width from a one-row frame, the height from the aspect.
      const row = yield* io("measure video display width", () =>
        videoFrame(ffmpeg, file, seconds, widthFilter, widthBytes, signal),
      );
      if (row.byteLength === 0 || row.byteLength % 4 !== 0)
        return yield* invalidPoster(
          `FFmpeg produced ${row.byteLength} bytes for one row.`,
        );
      const width = row.byteLength / 4;
      source = {
        width,
        height: Math.max(1, Math.round((width * frame.height) / frame.width)),
      };
    }
    const drawn = yield* picture(
      {
        type: "frame",
        pixels: raw,
        size: frame,
        box: POSTER_MAX,
        encoding: { format: "jpeg", quality: POSTER_QUALITY },
      },
      signal,
    );
    return { ...drawn, source };
  }
  return yield* invalidPoster("FFmpeg found no video frame to draw.");
});

let decoders: ThumbnailDecoders | null = null;
/**
 * Images are decoded in decoder processes, never in the server: a hostile one can only crash,
 * stall or exhaust its own process. As many as the limiter runs at once.
 */
function posterDecoders() {
  decoders ??= ThumbnailDecoders.create({
    size: concurrency,
    thumbnailSize: THUMBNAIL_SIZE,
    maxInputPixels: MAX_INPUT_PIXELS,
  });
  return decoders;
}

const picture = Effect.fn("PosterRender.picture")(function* (
  request: Extract<DecodeRequest, { type: "poster" | "frame" }>,
  signal: AbortSignal,
) {
  const decoders = yield* check("load poster decoders", posterDecoders);
  const reply = yield* decoders.decodeEffect(request, signal);
  if (reply.type !== "picture")
    return yield* new DriveFailure({
      operation: "decode poster",
      cause: decodeError(reply),
    });
  return {
    jpeg: new Uint8Array(reply.bytes),
    size: reply.size,
    source: reply.source,
  };
});

const imageMaster = (file: string, signal: AbortSignal) =>
  picture(
    {
      type: "poster",
      input: { type: "path", path: file },
      box: POSTER_MAX,
      quality: POSTER_QUALITY,
    },
    signal,
  );

const pdfMaster = Effect.fn("PosterRender.pdfMaster")(function* (
  file: OpenedDriveFile,
  signal: AbortSignal,
) {
  const [page] = (yield* PdfRenderEffects.info(file, signal)).sizes;
  if (!page)
    return yield* new DriveFailure({
      operation: "render PDF poster",
      cause: new Error("pdfinfo listed no first page."),
    });
  // A page has no pixels: drawn as wide as a poster may be, unless that would make it too tall.
  const width = Math.max(
    1,
    Math.min(
      POSTER_MAX.width,
      Math.floor((POSTER_MAX.height * page.width) / page.height),
    ),
  );
  const jpeg = yield* PdfRenderEffects.page(file, 1, width, signal);
  return {
    jpeg: new Uint8Array(jpeg),
    size: yield* sizeOf(jpeg, signal),
    source: {
      width: Math.max(1, Math.round(page.width)),
      height: Math.max(1, Math.round(page.height)),
    },
  };
});

const timedOut = (error: unknown) =>
  error instanceof ThumbnailTimeout ||
  (error instanceof PdfRenderFailed && error.cause instanceof ThumbnailTimeout);

/**
 * The largest poster of `file`, an opened `source`. Video and image renders take a slot of
 * this module's limiter; PDF pages take the page renderer's own, shared with the PDF viewer.
 */
const master = Effect.fn("PosterRender.master")(
  function* (
    source: PosterSource,
    file: OpenedDriveFile,
    signal: AbortSignal,
  ): Effect.fn.Return<PosterRenderResult, DriveFailure> {
    const { ffmpeg } = installed();
    if (!available(source) || (source === "video" && ffmpeg === null))
      return { kind: "unavailable" };
    const descriptor = `/proc/${process.pid}/fd/${file.handle.fd}`;
    let drawn: PosterMaster;
    if (source === "pdf") drawn = yield* pdfMaster(file, signal);
    else {
      drawn = yield* limit(
        source === "video" && ffmpeg !== null
          ? videoMaster(ffmpeg, descriptor, signal)
          : imageMaster(descriptor, signal),
        signal,
      );
      // The PDF renderer checks this itself.
      const stats = yield* io("verify poster version", () =>
        file.handle.stat(),
      );
      if (FileVersion.of(file.stats) !== FileVersion.of(stats))
        return { kind: "changed" };
    }
    if (drawn.source.width < 1 || drawn.source.height < 1)
      return { kind: "failed", cause: new Error("The source has no size.") };
    return { kind: "ready", master: drawn };
  },
  (effect, _source, _file, signal) =>
    effect.pipe(
      Effect.catch(({ cause: error }) =>
        Effect.sync((): PosterRenderResult => {
          // Checked first: a decoder killed on abort would otherwise read as a file it cannot draw.
          if (signal.aborted) return { kind: "cancelled" };
          if (error instanceof TRPCError && error.code === "TOO_MANY_REQUESTS")
            return { kind: "busy" };
          if (error instanceof PdfRenderUnavailable)
            return { kind: "unavailable" };
          if (error instanceof PdfChanged) return { kind: "changed" };
          if (timedOut(error)) return { kind: "timed_out" };
          return { kind: "failed", cause: error };
        }),
      ),
    ),
);

/** The stored size of the image `bytes`, read by a decoder process. */
const sizeOf = Effect.fn("PosterRender.sizeOf")(function* (
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  const decoders = yield* check("load poster decoders", posterDecoders);
  const reply = yield* decoders.decodeEffect(
    { type: "header", input: { type: "bytes", bytes } },
    signal,
  );
  if (reply.type !== "header")
    return yield* new DriveFailure({
      operation: "read poster dimensions",
      cause: decodeError(reply),
    });
  return { width: reply.header.width, height: reply.header.height };
});

/**
 * `jpeg`, a largest poster, scaled to at most `width` pixels wide; never enlarged. A PDF's
 * largest poster is Poppler's output, so it is decoded in a decoder process like any image.
 */
const scaled = Effect.fn("PosterRender.scaled")(function* (
  jpeg: Uint8Array<ArrayBuffer>,
  width: number,
  signal: AbortSignal,
) {
  const size = yield* sizeOf(jpeg, signal);
  if (size.width <= width) return jpeg;
  const scaled = yield* picture(
    {
      type: "poster",
      input: { type: "bytes", bytes: jpeg },
      // A largest poster is never taller than this, so only its width bounds it.
      box: { width, height: POSTER_MAX.height },
      quality: POSTER_QUALITY,
    },
    signal,
  );
  return scaled.jpeg;
});

export const PosterRenderEffects = { master, scaled } as const;

export const PosterRender = {
  sourceOf,
  available,
  master: previewPromise(master),
  scaled: previewPromise(scaled),
} as const;
