import { existsSync } from "node:fs";
import { TRPCError } from "@trpc/server";
import { DriveFile, type OpenedDriveFile } from "@nimbus/api/drive-file";
import { FileKind } from "@/lib/file-kind";
import { Exif, type Exposure, type Place, type TakenAt } from "./exif";
import { FileVersion } from "./file-version";
import { MediaProbe } from "./media-probe";
import { PdfRender } from "./pdf-render";
import { ThumbnailDecoders } from "./thumbnail-decoders";
import {
  createLimiter,
  decodeError,
  MAX_INPUT_PIXELS,
  THUMBNAIL_SIZE,
} from "./thumbnails";

/**
 * What a file's preview shows about its content, by kind, read the first time a preview asks
 * and kept for that version of the file. Never read on upload or for listings.
 */
export type MediaDetails =
  | {
      kind: "video";
      /** Seconds. */
      duration: number | null;
      /** Display size, as the poster is drawn. */
      width: number | null;
      height: number | null;
      frameRate: number | null;
      videoCodec: string | null;
      audioCodec: string | null;
      /** Bits per second. */
      bitrate: number | null;
      rotation: number | null;
    }
  | {
      kind: "audio";
      duration: number | null;
      bitrate: number | null;
      codec: string | null;
      channels: string | null;
      sampleRate: number | null;
    }
  | {
      kind: "image";
      /** Display size, its EXIF orientation applied. */
      width: number;
      height: number;
      taken: TakenAt | null;
      camera: string | null;
      lens: string | null;
      exposure: Exposure;
      /** Whether the photo records where it was taken; the place itself is asked for apart. */
      hasPlace: boolean;
    }
  | {
      kind: "pdf";
      pages: number;
      /** The first page's size in points, as shown. */
      pageSize: { width: number; height: number };
      title: string | null;
    }
  /** Nothing to read for this kind, or this server or file could not say. */
  | { kind: "none" };

type Read = { details: MediaDetails; place: Place | null };

const none: Read = { details: { kind: "none" }, place: null };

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
const limit = createLimiter(
  2,
  64,
  "Nimbus is reading many files' details right now. Try again in a moment.",
);

// Headers are read in decoder processes, never in the server: a hostile image can only crash,
// stall or exhaust its own process. Two, as many as the limiter runs at once.
let decoders: ThumbnailDecoders | null = null;
let limited: boolean | undefined;

async function imageDetails(
  source: string,
  signal: AbortSignal,
): Promise<Read> {
  limited ??= Bun.which("prlimit") !== null;
  if (!limited) return none;
  decoders ??= ThumbnailDecoders.create({
    size: 2,
    thumbnailSize: THUMBNAIL_SIZE,
    maxInputPixels: MAX_INPUT_PIXELS,
    timeoutMs: 10_000,
  });
  const reply = await decoders.decode(
    { type: "header", input: { type: "path", path: source } },
    signal,
  );
  if (reply.type !== "header") throw decodeError(reply);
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
}

async function mediaDetails(
  kind: "video" | "audio",
  source: string,
  signal: AbortSignal,
): Promise<Read> {
  const tool = probeTool();
  if (!tool) return none;
  const report = await MediaProbe.probe(tool, source, signal);
  if (!report) return none;
  if (kind === "audio" || !report.video)
    return {
      details: {
        kind: "audio",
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
}

async function pdfDetails(
  file: OpenedDriveFile,
  signal: AbortSignal,
): Promise<Read> {
  if (!PdfRender.available()) return none;
  const summary = await PdfRender.summary(file, signal);
  return {
    details: {
      kind: "pdf",
      pages: summary.count,
      pageSize: summary.firstPage,
      title: summary.title,
    },
    place: null,
  };
}

/** Reads one opened version. Failures the file causes are `none`; a full queue throws. */
async function read(name: string, file: OpenedDriveFile): Promise<Read> {
  const kind = FileKind.of(name).type;
  if (
    kind !== "video" &&
    kind !== "audio" &&
    kind !== "image" &&
    kind !== "pdf"
  )
    return none;
  const source = descriptorPaths
    ? `/proc/${process.pid}/fd/${file.handle.fd}`
    : null;
  if (!source) return none;
  // Its own deadline: a read is shared by everyone who asks, so no one request's leaving stops it.
  const signal = AbortSignal.timeout(15_000);
  try {
    return await limit(async () => {
      if (kind === "image") return imageDetails(source, signal);
      if (kind === "pdf") return pdfDetails(file, signal);
      return mediaDetails(kind, source, signal);
    }, signal);
  } catch (error) {
    if (error instanceof TRPCError && error.code === "TOO_MANY_REQUESTS")
      throw error;
    console.warn(`Nimbus could not read the details of a ${kind} file.`, error);
    return none;
  }
}

/** Reads by file version, most recent last; at most this many are kept. */
const cache = new Map<string, Promise<Read>>();
const maxCached = 2_000;

/**
 * The details of the file at `absolute` (`relative` in the drive), read once per version: a
 * write, or another file renamed over the path, makes a new version (see FileVersion). Callers
 * authorize the read first.
 */
async function of(relative: string, absolute: string): Promise<Read> {
  const file = await DriveFile.openFile(absolute);
  try {
    const key = `${relative}\0${FileVersion.of(file.stats)}`;
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      return await cached;
    }
    const reading = read(relative, file);
    cache.set(key, reading);
    if (cache.size > maxCached) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    try {
      return await reading;
    } catch (error) {
      // A full queue is not an answer about the file: the next request reads it again.
      cache.delete(key);
      throw error;
    }
  } finally {
    await file.handle.close();
  }
}

/** Forget everything read. Tests only. */
function forgetForTest() {
  cache.clear();
}

export const FileDetails = { of, forgetForTest } as const;
