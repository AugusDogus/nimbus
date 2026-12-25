import { open } from "node:fs/promises";
import { decoderPriority } from "./process-priority";
import { FileSignature } from "@/lib/file-signature";
import { EpubPackage } from "./epub-package";
import { MobiHeader } from "./mobi-header";
import {
  decodeError,
  finishThumbnail,
  THUMBNAIL_SIZE,
  ThumbnailMissing,
  thumbnailDecoders,
  ThumbnailTimeout,
  type ThumbnailRenderer,
} from "./thumbnails";

/** Hard bounds for one decoder process; inputs are untrusted user files. */
type Limits = {
  /** Wall-clock deadline before SIGKILL. */
  timeoutMs: number;
  /** Address-space limit (RLIMIT_AS). */
  memoryBytes: number;
  /** CPU-time limit (RLIMIT_CPU). */
  cpuSeconds: number;
  /** Output beyond this is treated as hostile and the process is killed. */
  maxOutputBytes: number;
};

/**
 * What a bounded run reads: a decoder's stdout, which counts only on a clean exit, or the
 * report a tool prints to stderr, such as FFmpeg's description of its input, whatever it exits
 * with (FFmpeg exits 1 when given an input and no output).
 */
type Capture = "stdout" | "stderr";

/** A bounded run that ended by itself with a code other than 0. */
export class BoundedExit extends Error {
  override name = "BoundedExit";
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/**
 * Run a decoder under prlimit with no stdin and one captured, capped stream; the other is
 * discarded. Resolves with stdout only on a clean exit, and with stderr on any exit that was
 * not a kill.
 */
export async function runBounded(
  command: readonly string[],
  limits: Limits,
  signal: AbortSignal,
  capture: Capture = "stdout",
) {
  const child = Bun.spawn(
    [
      ...decoderPriority,
      "prlimit",
      `--as=${limits.memoryBytes}`,
      `--cpu=${limits.cpuSeconds}`,
      "--core=0",
      "--nofile=64",
      `--fsize=0`,
      "--",
      ...command,
    ],
    {
      stdin: "ignore",
      stdout: capture === "stdout" ? "pipe" : "ignore",
      stderr: capture === "stderr" ? "pipe" : "ignore",
      timeout: limits.timeoutMs,
      killSignal: "SIGKILL",
      signal,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    },
  );
  const chunks: Uint8Array[] = [];
  let size = 0;
  const output = capture === "stdout" ? child.stdout : child.stderr;
  if (!output)
    throw new Error(`${command[0]} started without its ${capture} piped.`);
  const reader = output.getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > limits.maxOutputBytes) {
      child.kill("SIGKILL");
      await reader.cancel();
      break;
    }
    chunks.push(read.value);
  }
  const code = await child.exited;
  if (signal.aborted) throw signal.reason;
  // Killed at the wall-clock deadline, not for its output or CPU time (RLIMIT_CPU sends SIGXCPU).
  if (child.signalCode === "SIGKILL" && size <= limits.maxOutputBytes)
    throw new ThumbnailTimeout(
      `${command[0]} did not finish within ${limits.timeoutMs} ms.`,
    );
  if (
    (capture === "stdout" ? code !== 0 : child.signalCode !== null) ||
    size > limits.maxOutputBytes
  ) {
    const message = `${command[0]} exited with ${child.signalCode ?? `code ${code}`} after producing ${size} bytes.`;
    throw child.signalCode === null
      ? new BoundedExit(message, code)
      : new Error(message);
  }
  return Buffer.concat(chunks);
}

/** First page via Poppler, scaled by Poppler itself so decoding stays small. */
export const pdfRenderer =
  (pdftoppm: string): ThumbnailRenderer =>
  async (absolute, signal) =>
    finishThumbnail(
      await runBounded(
        [
          pdftoppm,
          "-f",
          "1",
          "-l",
          "1",
          "-singlefile",
          "-cropbox",
          "-scale-to",
          String(THUMBNAIL_SIZE),
          "-hide-annotations",
          "-png",
          absolute,
        ],
        {
          timeoutMs: 5_000,
          memoryBytes: 512 * 1024 * 1024,
          cpuSeconds: 3,
          maxOutputBytes: 4 * 1024 * 1024,
        },
        signal,
      ),
      signal,
    );

/**
 * Pictures office documents keep of their first page or slide, where looked for: Office's
 * (saved by PowerPoint, and by Word and Excel when asked), then OpenDocument's (always saved).
 * Office may keep a Windows metafile instead, which is not drawn.
 */
const officeThumbnails = [
  "docProps/thumbnail.jpeg",
  "docProps/thumbnail.png",
  "Thumbnails/thumbnail.png",
] as const;

/**
 * An office document's own thumbnail, read out of its ZIP package by a bounded bsdtar. Only a
 * file whose first bytes are a ZIP's is read.
 */
export const officeRenderer =
  (bsdtar: string): ThumbnailRenderer =>
  async (absolute, signal) => {
    const head = new Uint8Array(
      await Bun.file(absolute).slice(0, 4).arrayBuffer(),
    );
    if (FileSignature.identify(head, "").id !== "zip")
      throw new ThumbnailMissing("The file is not a ZIP package.");
    for (const entry of officeThumbnails) {
      let picture: Buffer;
      try {
        picture = await runBounded(
          [bsdtar, "-x", "-O", "-q", "-f", absolute, "--", entry],
          {
            timeoutMs: 5_000,
            memoryBytes: 512 * 1024 * 1024,
            cpuSeconds: 3,
            maxOutputBytes: 4 * 1024 * 1024,
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted || error instanceof ThumbnailTimeout) throw error;
        // Not in the package, or more than a thumbnail's worth: look for the next.
        continue;
      }
      if (picture.byteLength > 0) return finishThumbnail(picture, signal);
    }
    throw new ThumbnailMissing("The document keeps no thumbnail.");
  };

/**
 * An EPUB's cover picture, as its package document names it, read out by bounded bsdtar runs
 * (see EpubPackage) and resized by the bounded image decoder. `absolute` is the verified
 * descriptor's path, opened again here for reading.
 */
export const epubRenderer: ThumbnailRenderer = async (absolute, signal) => {
  const handle = await open(absolute, "r");
  try {
    const picture = await EpubPackage.cover(
      { handle, stats: await handle.stat() },
      signal,
    );
    if (picture === null)
      throw new ThumbnailMissing("The book names no cover picture.");
    return await finishThumbnail(picture, signal);
  } finally {
    await handle.close();
  }
};

/**
 * A Kindle book's cover picture, from the record its EXTH header names (see MobiHeader), resized
 * by the bounded image decoder. `absolute` is the verified descriptor's path, opened again here.
 */
export const kindleRenderer: ThumbnailRenderer = async (absolute, signal) => {
  const handle = await open(absolute, "r");
  try {
    const picture = await MobiHeader.cover({
      handle,
      stats: await handle.stat(),
    });
    if (picture === null)
      throw new ThumbnailMissing("The book names no cover picture.");
    return await finishThumbnail(picture, signal);
  } finally {
    await handle.close();
  }
};

/** The size of a raw RGBA frame ending each row with one transparent pixel, or null. */
export function paddedSize(
  raw: Uint8Array,
): { width: number; height: number } | null {
  let width = 0;
  while (width * 4 + 3 < raw.byteLength && raw[width * 4 + 3] !== 0) width++;
  const rowBytes = (width + 1) * 4;
  if (width === 0 || width * 4 + 3 >= raw.byteLength) return null;
  if (raw.byteLength % rowBytes !== 0) return null;
  return { width, height: raw.byteLength / rowBytes };
}

/**
 * One raw RGBA frame `seconds` into a video, through `filter`, from a single-threaded FFmpeg
 * that reads only local files of the container formats Nimbus decodes. Empty when the video has
 * no frame there. Output beyond `maxOutputBytes` fails the render.
 */
export const videoFrame = (
  ffmpeg: string,
  absolute: string,
  seconds: number,
  filter: string,
  maxOutputBytes: number,
  signal: AbortSignal,
) =>
  runBounded(
    [
      ffmpeg,
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-max_alloc",
      String(64 * 1024 * 1024),
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      // AVI, Windows Media, Flash video and Bink: video browsers cannot play, shown by a frame.
      "mov,matroska,ogg,avi,asf,flv,bink",
      "-probesize",
      "1048576",
      "-analyzeduration",
      "1000000",
      "-max_probe_packets",
      "128",
      "-max_streams",
      "16",
      "-threads",
      "1",
      "-max_pixels",
      String(16_777_216),
      "-ss",
      String(seconds),
      "-i",
      `file:${absolute}`,
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-dn",
      "-frames:v",
      "1",
      "-filter_threads",
      "1",
      "-vf",
      filter,
      "-c:v",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    {
      timeoutMs: 8_000,
      memoryBytes: 1024 * 1024 * 1024,
      cpuSeconds: 5,
      maxOutputBytes,
    },
    signal,
  );

/**
 * The frame at its display shape (square pixels, turned by its rotation, which FFmpeg applies
 * itself), fit inside the thumbnail square. A preview shows it as the video's poster at the
 * video's own proportions. Made opaque, then given one transparent column on the right: the raw
 * output has no header, and that column marks where each row ends.
 */
const thumbnailFilter = [
  "scale=w='round(iw*sar)':h=ih",
  "setsar=1",
  `scale=w=${THUMBNAIL_SIZE}:h=${THUMBNAIL_SIZE}:force_original_aspect_ratio=decrease`,
  "format=rgb24",
  "format=rgba",
  "pad=w=iw+1:h=ih:x=0:y=0:color=black@0",
].join(",");

const frameAt = (
  ffmpeg: string,
  absolute: string,
  seconds: number,
  signal: AbortSignal,
) =>
  videoFrame(
    ffmpeg,
    absolute,
    seconds,
    thumbnailFilter,
    (THUMBNAIL_SIZE + 1) * THUMBNAIL_SIZE * 4,
    signal,
  );

/** One frame near the start, decoded by a single-threaded, bounded FFmpeg. */
export const videoRenderer =
  (ffmpeg: string): ThumbnailRenderer =>
  async (absolute, signal) => {
    let raw = await frameAt(ffmpeg, absolute, 1, signal);
    // Clips shorter than a second have no frame at 1s.
    if (raw.byteLength === 0) raw = await frameAt(ffmpeg, absolute, 0, signal);
    const frame = paddedSize(raw);
    if (!frame)
      throw new Error(
        `FFmpeg produced ${raw.byteLength} bytes of no frame size instead of one frame within ${THUMBNAIL_SIZE}px.`,
      );
    const reply = await thumbnailDecoders().decode(
      {
        type: "frame",
        pixels: raw,
        size: frame,
        box: { width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE },
        encoding: { format: "webp", quality: 75 },
      },
      signal,
    );
    if (reply.type !== "picture") throw decodeError(reply);
    return reply.bytes;
  };

/** Copy the embedded picture, then let the bounded image decoder resize it. No audio decoding. */
export const audioCoverRenderer =
  (ffmpeg: string): ThumbnailRenderer =>
  async (absolute, signal) => {
    const picture = await runBounded(
      [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-max_alloc",
        String(64 * 1024 * 1024),
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        "mov,matroska,ogg,mp3,flac,wav,aac",
        "-probesize",
        "1048576",
        "-analyzeduration",
        "1000000",
        "-max_probe_packets",
        "128",
        "-max_streams",
        "16",
        "-threads",
        "1",
        "-i",
        `file:${absolute}`,
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-c:v",
        "copy",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      {
        timeoutMs: 5000,
        memoryBytes: 512 * 1024 * 1024,
        cpuSeconds: 3,
        maxOutputBytes: 8 * 1024 * 1024,
      },
      signal,
    );
    return finishThumbnail(picture, signal);
  };
