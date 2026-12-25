import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import { previewPromise } from "./preview-runtime";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { driveError, io } from "@nimbus/api/drive-runtime";
import { ThumbnailRenderFailure } from "./contracts/thumbnail";
import { makeLimiter } from "./implementation/preview-jobs";
import { layer, Thumbnails } from "./implementation/thumbnails";
import { isFsError } from "@nimbus/api/safe-path";
import type { FileKind } from "@/lib/file-kind";
import { THUMBNAIL_SIZE } from "@/lib/thumbnail-kind";
import { ThumbnailDecoders } from "./thumbnail-decoders";
import type { DecodeReply } from "./thumbnail-frames";

/** A file on disk whose thumbnail is requested. */
export type ThumbnailSource = {
  absolute: string;
  relative: string;
  size: number;
  mtimeMs: number;
  kind: FileKind;
};

export type { ThumbnailResult } from "./contracts/thumbnail";

/** Produces a WebP thumbnail. Abort means every requester left: stop work. */
export type ThumbnailRenderer = (
  absolute: string,
  signal: AbortSignal,
) => Promise<Uint8Array>;

type RendererKind =
  | "audio"
  | "image"
  | "pdf"
  | "video"
  | "office"
  | "epub"
  | "kindle";

export { THUMBNAIL_SIZE };
/**
 * Bumped per kind when its thumbnails are drawn differently, so cached ones and ETags are
 * replaced. Video 2: the frame's own shape, no longer letterboxed into a square. PDF 2: the
 * page's crop box. EPUB 2: covers declared as image/jpg.
 */
const formatVersion = (kind: FileKind) =>
  kind.type === "video" ||
  kind.type === "pdf" ||
  (kind.type === "book" && kind.format === "epub")
    ? 2
    : 1;
// Matches the decoded-pixel bound used before this module; about 160 MB of RGBA.
export const MAX_INPUT_PIXELS = 40_000_000;
/** Content-addressed: changes whenever the file's path, mtime or size do. */
export function thumbnailTag(
  source: Pick<ThumbnailSource, "relative" | "mtimeMs" | "size" | "kind">,
) {
  return createHash("sha256")
    .update(
      `${formatVersion(source.kind)}\0${source.relative}\0${source.mtimeMs}\0${source.size}`,
    )
    .digest("hex");
}

/**
 * A render that ran out of time. A busy server can cause it as well as a hostile file, so it
 * is retried once later instead of being remembered as a file that cannot be rendered.
 */
export class ThumbnailTimeout extends Error {
  override name = "ThumbnailTimeout";
}

/**
 * The file has no picture to draw a thumbnail from, such as an office document saved without
 * one. Remembered like a failure until the file changes, but not worth a warning.
 */
export class ThumbnailMissing extends Error {
  override name = "ThumbnailMissing";
}

/** Thumbnail jobs at once, and so decoder processes at most. */
const defaultConcurrency = Math.max(
  1,
  Math.min(4, Math.floor(availableParallelism() / 2)),
);

let decoders: ThumbnailDecoders | null = null;

/** The decoder processes thumbnails are drawn in, as many as thumbnail jobs run at once. */
export function thumbnailDecoders() {
  decoders ??= ThumbnailDecoders.create({
    size: defaultConcurrency,
    thumbnailSize: THUMBNAIL_SIZE,
    maxInputPixels: MAX_INPUT_PIXELS,
  });
  return decoders;
}

/**
 * Resize a still image, a file by its path or bytes, to the final WebP thumbnail, decoded in a
 * bounded decoder process, never in the server (see ThumbnailDecoders).
 */
export async function finishThumbnail(
  input: string | Uint8Array,
  signal: AbortSignal,
) {
  const reply = await thumbnailDecoders().decode(
    typeof input === "string"
      ? { type: "path", path: input }
      : { type: "bytes", bytes: input },
    signal,
  );
  if (reply.type === "thumbnail") return reply.webp;
  throw decodeError(reply);
}

/** The error a decoder's reply that is not what was asked for stands for. */
export function decodeError(reply: DecodeReply) {
  if (reply.type === "timeout") return new ThumbnailTimeout(reply.message);
  return new Error(
    reply.type === "failed"
      ? `The image could not be decoded: ${reply.message}`
      : `The image decoder sent an unexpected ${reply.type} reply.`,
  );
}

export const imageRenderer: ThumbnailRenderer = (absolute, signal) =>
  finishThumbnail(absolute, signal);

/** Promise boundary for callers that still submit native tasks. */
export function createLimiter(limit: number, maxQueued: number, busy: string) {
  const admit = makeLimiter(limit, maxQueued, busy);
  return <T>(task: () => Promise<T>, signal: AbortSignal) =>
    admit(io("run limited task", task), signal).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    );
}

const renderer = (render: ThumbnailRenderer) => (absolute: string) =>
  Effect.tryPromise({
    try: (signal) => render(absolute, signal),
    catch: (cause) =>
      new ThumbnailRenderFailure({
        kind:
          cause instanceof ThumbnailTimeout
            ? "timeout"
            : cause instanceof ThumbnailMissing
              ? "missing"
              : "failed",
        cause,
      }),
  });

export function createThumbnailer({
  cacheDirectory,
  renderers,
  concurrency = defaultConcurrency,
  maxQueued = 256,
}: {
  cacheDirectory: string;
  renderers: Partial<Record<RendererKind, ThumbnailRenderer>>;
  concurrency?: number;
  maxQueued?: number;
}) {
  const optional = <A>(operation: string, read: () => Promise<A>) =>
    io(operation, read).pipe(
      Effect.catchTags({
        DriveFailure: (error) =>
          isFsError(error.cause, "ENOENT") ? Effect.succeed(null) : error,
      }),
    );
  const timeoutFile = (tag: string) =>
    path.join(cacheDirectory, `${tag}.timeout`);

  const store = Effect.fn("ThumbnailCache.store")(function* (
    filename: string,
    body: Uint8Array,
  ) {
    yield* io("create thumbnail cache", () =>
      mkdir(cacheDirectory, { recursive: true }),
    );
    const temporary = path.join(cacheDirectory, `${randomUUID()}.tmp`);
    yield* Effect.acquireUseRelease(
      Effect.succeed(temporary),
      (file) =>
        io("write temporary thumbnail", () => writeFile(file, body)).pipe(
          Effect.andThen(
            io("publish thumbnail", () =>
              rename(file, path.join(cacheDirectory, filename)),
            ),
          ),
        ),
      (file) =>
        io("remove temporary thumbnail", () => rm(file, { force: true })),
    );
  }, Effect.uninterruptible);

  const runtime = ManagedRuntime.make(
    layer(
      {
        read: (filename) =>
          optional(
            "read cached thumbnail",
            async () =>
              new Uint8Array(
                await readFile(path.join(cacheDirectory, filename)),
              ),
          ),
        timedOutAt: (tag) =>
          optional(
            "read thumbnail timeout",
            async () => (await stat(timeoutFile(tag))).mtimeMs,
          ),
        store,
        clearTimeout: (tag) =>
          io("clear thumbnail timeout", () =>
            rm(timeoutFile(tag), { force: true }),
          ),
      },
      concurrency,
      maxQueued,
    ),
  );
  const renders = new Map<ThumbnailRenderer, ReturnType<typeof renderer>>();
  for (const render of Object.values(renderers))
    if (render) renders.set(render, renderer(render));

  const getEffect = Effect.fn("Thumbnailer.get")(function* (
    source: ThumbnailSource,
    signal: AbortSignal,
  ) {
    const kind = source.kind.type;
    const render =
      kind === "audio" ||
      kind === "image" ||
      kind === "pdf" ||
      kind === "video" ||
      kind === "office"
        ? renderers[kind]
        : source.kind.type === "book"
          ? renderers[source.kind.format === "epub" ? "epub" : "kindle"]
          : source.kind.type === "unplayable" && source.kind.media === "video"
            ? renderers.video
            : undefined;
    const draw = render && renders.get(render);
    if (!draw) return { type: "unavailable" } as const;
    const service = Context.get(yield* runtime.contextEffect, Thumbnails);
    return yield* service.get(
      {
        tag: thumbnailTag(source),
        relative: source.relative,
        absolute: source.absolute,
        render: draw,
      },
      signal,
    );
  });
  return {
    getEffect,
    get: previewPromise(getEffect),
    close: () => runtime.dispose(),
  };
}
