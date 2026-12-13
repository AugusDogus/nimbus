import { existsSync } from "node:fs";
import * as Effect from "effect/Effect";
import { io } from "@nimbus/api/drive-runtime";
import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import { segmentSeconds } from "../lib/video-preview";
import { MediaProbe } from "./media-probe";
import { lowPriority } from "./process-priority";
import { runBounded } from "./thumbnail-renderers";
import { makeLimiter } from "./implementation/preview-jobs";
import { unchanged } from "./implementation/media-file";

const admit = makeLimiter(
  2,
  6,
  "Video previews are busy. Try again in a moment.",
);
const priority = lowPriority();

export function videoEncoder() {
  return existsSync("/proc/self/fd") && Bun.which("prlimit")
    ? Bun.which("ffmpeg")
    : null;
}

// Each fragment starts on a keyframe with its own initialization segment. No
// filesystem output or access by filename, even when the drive entry is moved.
function encode(
  ffmpeg: string,
  source: string,
  part: number,
  signal: AbortSignal,
) {
  return runBounded(
    [
      ...priority,
      ffmpeg,
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-max_alloc",
      "67108864",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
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
      "2",
      "-max_pixels",
      "16777216",
      "-ss",
      (part * segmentSeconds).toFixed(3),
      "-i",
      `file:${source}`,
      "-map",
      "0:V:0",
      "-map",
      "0:a:0?",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-t",
      String(segmentSeconds),
      "-filter_threads",
      "1",
      "-vf",
      "fps=30,scale=w='min(iw,1280)':h='min(ih,720)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-threads:v",
      "2",
      "-preset",
      "veryfast",
      "-profile:v",
      "main",
      "-level:v",
      "3.1",
      "-bf",
      "0",
      "-crf",
      "22",
      "-maxrate",
      "4M",
      "-bufsize",
      "4M",
      "-c:a",
      "aac",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-b:a",
      "128k",
      "-movflags",
      "+frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "pipe:1",
    ],
    {
      timeoutMs: 20000,
      memoryBytes: 1536 * 1024 * 1024,
      cpuSeconds: 20,
      maxOutputBytes: 6 * 1024 * 1024,
    },
    signal,
  );
}

export const videoSegment = Effect.fn("Video.segment")(
  function* (
    ffmpeg: string,
    file: OpenedDriveFile,
    part: number,
    first: boolean,
    signal: AbortSignal,
  ) {
    const source = `/proc/${process.pid}/fd/${file.handle.fd}`;
    const duration = first
      ? (yield* io("read video duration", () =>
          MediaProbe.probe(ffmpeg, source, signal),
        ))?.duration
      : undefined;
    if (first && (!duration || part * segmentSeconds >= duration)) return null;
    const bytes = yield* io("encode video segment", () =>
      encode(ffmpeg, source, part, signal),
    );
    if (!(yield* unchanged(file))) return "changed" as const;
    return { bytes, duration };
  },
  (task, _ffmpeg, _file, _part, _first, signal) => admit(task, signal),
);
