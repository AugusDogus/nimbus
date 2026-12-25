import { existsSync } from "node:fs";
import { TRPCError } from "@trpc/server";
import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import { FileKind, type BookFormat } from "@/lib/file-kind";
import { Exif } from "./exif";
import * as Effect from "effect/Effect";
import { check, io, driveError, DriveFailure } from "@nimbus/api/drive-runtime";
import { makeLimiter } from "./implementation/preview-jobs";
import { make, type Read } from "./implementation/file-details";
import type { MediaCache } from "./media-cache";
import { MediaProbe } from "./media-probe";
import { PdfRender, PdfRenderEffects, PdfRenderFailed } from "./pdf-render";
import { ThumbnailDecoders } from "./thumbnail-decoders";
import { BoundedExit } from "./thumbnail-renderers";
import { decodeError, MAX_INPUT_PIXELS, THUMBNAIL_SIZE } from "./thumbnails";
import { ArchiveContents } from "./archive-contents";
import { EpubPackageEffects } from "./epub-package";
import { MobiHeaderEffects } from "./mobi-header";

const none: Read = { details: { kind: "none" }, place: null };

/** What was read, or that the file itself cannot be: reading that version again finds the same. */
type Attempt = Read | "unreadable";

/** A decoder refused the image, rather than failing or running out of time itself. */
class ImageUndecodable extends Error {
  override name = "ImageUndecodable";
}

/** Whether the file caused `error`: its decoder refused it, or pdfinfo could not open it. */
const fileCaused = (error: unknown) =>
  error instanceof ImageUndecodable ||
  (error instanceof PdfRenderFailed &&
    error.cause instanceof BoundedExit &&
    error.cause.code === 1);

/** Linux names each open descriptor under /proc, where a child process can open it too. */
const descriptorPaths = existsSync("/proc/self/fd");

let ffmpeg: string | null | undefined;
const probeTool = () => {
  ffmpeg ??=
    descriptorPaths && Bun.which("prlimit") !== null
      ? Bun.which("ffmpeg")
      : null;
  return ffmpeg;
};

// Header reads are short; two at once keep them from crowding out posters and thumbnails.
const limit = makeLimiter(
  2,
  64,
  "Nimbus is reading many files' details right now. Try again in a moment.",
);

// Headers are read in decoder processes, never in the server: a hostile image can only crash,
// stall or exhaust its own process. Two, as many as the limiter runs at once.
let decoders: ThumbnailDecoders | null = null;
let limited: boolean | undefined;

const imageDetails = Effect.fn("FileDetails.imageDetails")(function* (
  source: string,
  signal: AbortSignal,
): Effect.fn.Return<Read, DriveFailure> {
  limited ??= Bun.which("prlimit") !== null;
  if (!limited) return none;
  decoders ??= yield* check("start image decoders", () =>
    ThumbnailDecoders.create({
      size: 2,
      thumbnailSize: THUMBNAIL_SIZE,
      maxInputPixels: MAX_INPUT_PIXELS,
      timeoutMs: 10_000,
    }),
  );
  const pool = decoders;
  const reply = yield* pool.decodeEffect(
    { type: "header", input: { type: "path", path: source } },
    signal,
  );
  if (reply.type !== "header")
    return yield* new DriveFailure({
      operation: "decode image header",
      cause:
        reply.type === "failed" && reply.undecodable
          ? new ImageUndecodable(decodeError(reply).message)
          : decodeError(reply),
    });
  const { width, height, orientation, exif } = reply.header;
  // EXIF orientations 5 to 8 turn the image a quarter.
  const turned = orientation >= 5;
  const facts = Exif.parse(exif ?? undefined);
  return {
    details: {
      kind: "image",
      width: turned ? height : width,
      height: turned ? width : height,
      taken: facts.taken,
      camera: facts.camera,
      lens: facts.lens,
      exposure: facts.exposure,
      hasPlace: facts.place !== null,
    },
    place: facts.place,
  };
});

const mediaDetails = Effect.fn("FileDetails.mediaDetails")(function* (
  kind: "video" | "audio",
  source: string,
  signal: AbortSignal,
): Effect.fn.Return<Attempt, DriveFailure> {
  const tool = probeTool();
  if (!tool) return none;
  const report = yield* io("probe media header", () =>
    MediaProbe.probe(tool, source, signal),
  );
  if (!report) return "unreadable";
  if (kind === "audio" || !report.video)
    return {
      details: {
        kind: "audio",
        tags: report.tags,
        duration: report.duration,
        bitrate: report.audio?.bitrate ?? report.bitrate,
        codec: report.audio?.codec ?? null,
        channels: report.audio?.channels ?? null,
        sampleRate: report.audio?.sampleRate ?? null,
      },
      place: null,
    };
  return {
    details: {
      kind: "video",
      duration: report.duration,
      width: report.video.width,
      height: report.video.height,
      frameRate: report.video.frameRate,
      videoCodec: report.video.codec,
      audioCodec: report.audio?.codec ?? null,
      bitrate: report.bitrate,
      rotation: report.video.rotation,
    },
    place: null,
  };
});

const pdfDetails = Effect.fn("FileDetails.pdfDetails")(function* (
  file: OpenedDriveFile,
  signal: AbortSignal,
): Effect.fn.Return<Read, DriveFailure> {
  if (!PdfRender.available()) return none;
  const summary = yield* PdfRenderEffects.summary(file, signal);
  return {
    details: {
      kind: "pdf",
      pages: summary.count,
      pageSize: summary.firstPage,
      title: summary.title,
    },
    place: null,
  };
});

/**
 * A book's title, author, whether it names a cover and whether it is copy-protected: an EPUB's
 * from its package document, a Kindle book's from its MOBI and EXTH headers. A damaged Kindle
 * book has no title, author or cover, and is protected only when record 0 still says so.
 */
const bookDetails = Effect.fn("FileDetails.bookDetails")(function* (
  format: BookFormat,
  file: OpenedDriveFile,
  signal: AbortSignal,
): Effect.fn.Return<Read, DriveFailure> {
  if (format !== "epub") {
    const found = yield* MobiHeaderEffects.read(file);
    return {
      details:
        found.type === "ready"
          ? {
              kind: "book",
              title: found.facts.title,
              author: found.facts.author,
              cover: found.facts.cover !== null,
              protection: found.facts.protection,
            }
          : {
              kind: "book",
              title: null,
              author: null,
              cover: false,
              protection: found.protection,
            },
      place: null,
    };
  }
  if (!ArchiveContents.available()) return none;
  const { facts } = yield* EpubPackageEffects.read(file, signal);
  return {
    details: {
      kind: "book",
      title: facts.title,
      author: facts.author,
      cover: facts.cover !== null,
      protection: "none",
    },
    place: null,
  };
});

/**
 * Reads one opened version. A file that cannot be read is `unreadable`; other failures, such as
 * a missing tool or a passed deadline, are `none`; a full queue throws.
 */
const attempt = Effect.fn("FileDetails.attempt")(function* (
  name: string,
  file: OpenedDriveFile,
  signal?: AbortSignal,
): Effect.fn.Return<Attempt, DriveFailure> {
  const fileKind = FileKind.of(name);
  const kind = fileKind.type;
  if (
    fileKind.type !== "video" &&
    fileKind.type !== "audio" &&
    fileKind.type !== "image" &&
    fileKind.type !== "pdf" &&
    fileKind.type !== "book"
  )
    return none;
  const source = descriptorPaths
    ? `/proc/${process.pid}/fd/${file.handle.fd}`
    : null;
  if (!source) return none;

  const deadline = signal ?? AbortSignal.timeout(15_000);
  const task: Effect.Effect<Attempt, DriveFailure> =
    fileKind.type === "image"
      ? imageDetails(source, deadline)
      : fileKind.type === "pdf"
        ? pdfDetails(file, deadline)
        : fileKind.type === "book"
          ? bookDetails(fileKind.format, file, deadline)
          : mediaDetails(fileKind.type, source, deadline);
  return yield* limit(Effect.uninterruptible(task), deadline).pipe(
    Effect.catch((error) => {
      if (
        error.cause instanceof TRPCError &&
        error.cause.code === "TOO_MANY_REQUESTS"
      )
        return error;
      if (deadline.aborted) return Effect.succeed(none);
      console.warn(
        `Nimbus could not read the details of a ${kind} file.`,
        error.cause,
      );
      return Effect.succeed<Attempt>(
        fileCaused(error.cause) ? "unreadable" : none,
      );
    }),
  );
});

/** As `attempt`, with `none` for a file that cannot be read too. */
const read = Effect.fn("FileDetails.read")(function* (
  name: string,
  file: OpenedDriveFile,
  signal?: AbortSignal,
) {
  const found = yield* attempt(name, file, signal);
  return found === "unreadable" ? none : found;
});

const details = Effect.runSync(
  make(read, (message, cause) => console.warn(message, cause)),
);
export const FileDetailsEffects = {
  of: details.of,
  media: details.media,
  versioned: details.versioned,
  attempt,
} as const;

const run = <A>(effect: Effect.Effect<A, DriveFailure>) =>
  effect.pipe(Effect.mapError(driveError), Effect.runPromise);

export const FileDetails = {
  of: (relative: string, absolute: string) =>
    run(details.of(relative, absolute)),
  media: (relative: string, absolute: string, store: MediaCache | undefined) =>
    run(details.media(relative, absolute, store)),
  read: (name: string, file: OpenedDriveFile, signal?: AbortSignal) =>
    run(read(name, file, signal)),
  closeDecoders: () => {
    decoders?.close();
    decoders = null;
  },
  forgetForTest: () => Effect.runSync(details.clear),
} as const;
