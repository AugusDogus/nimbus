import { AudioTagsReader } from "./audio-tags";
import type { AudioTags } from "./contracts/media";
import { runBounded } from "./thumbnail-renderers";

/**
 * What FFmpeg says about a video or audio file's container and first streams, read from the
 * description it prints of its input. The same bounded, single-threaded FFmpeg the poster
 * renderer runs, limited to its container formats plus standalone audio, reads only headers here:
 * no frame is decoded. Lines are matched at FFmpeg's own indentation, so a tag value cannot pose as one.
 */
export type MediaReport = {
  tags: AudioTags;
  /** Seconds, or null when the container does not say. */
  duration: number | null;
  /** Bits per second, the whole file. */
  bitrate: number | null;
  video: {
    codec: string;
    /** Display size: square pixels, turned by the rotation. */
    width: number;
    height: number;
    frameRate: number | null;
    /** Degrees the frames are turned when shown, or null when not turned. */
    rotation: number | null;
  } | null;
  audio: {
    codec: string;
    sampleRate: number | null;
    /** As FFmpeg names the layout: mono, stereo, 5.1(side), "3 channels". */
    channels: string | null;
    bitrate: number | null;
  } | null;
};

const kilobits = (value: string | undefined) =>
  value === undefined ? null : Number(value) * 1000;

/**
 * FFmpeg's name for a layout, except that one or two channels it has no layout for (as older
 * builds report WAV) read as the mono or stereo they are.
 */
function channelLayout(value: string | undefined) {
  const name = value?.trim();
  if (name === undefined || name === "") return null;
  if (/^1 channels?$/.test(name)) return "mono";
  if (name === "2 channels") return "stereo";
  return name;
}

function seconds(value: string) {
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value);
  if (!match) return null;
  const [, hours, minutes, rest] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(rest);
}

function parse(output: string): MediaReport | null {
  const lines = output.split("\n");
  if (!lines.some((line) => /^Input #0, /.test(line))) return null;
  const report: Omit<MediaReport, "tags"> = {
    duration: null,
    bitrate: null,
    video: null,
    audio: null,
  };
  /** The stream whose indented lines follow, so side data is read for the first video only. */
  let current: "video" | "other" | null = null;
  for (const line of lines) {
    const duration = /^ {2}Duration: ([^,]+),(?:.*bitrate: (\d+) kb\/s)?/.exec(
      line,
    );
    if (duration) {
      report.duration = seconds(duration[1] ?? "");
      report.bitrate = kilobits(duration[2]);
      continue;
    }
    const stream = /^ {2}Stream #0:\d+\S*: (Video|Audio): (.*)$/.exec(line);
    if (stream) {
      const [, type, rest = ""] = stream;
      const codec = /^([a-z0-9_]+)/i.exec(rest)?.[1] ?? "unknown";
      current = "other";
      if (type === "Video" && !report.video) {
        const size = /(?:^|[ ,])(\d{1,5})x(\d{1,5})(?=[ ,]|$)/.exec(rest);
        if (!size) continue;
        const aspect = /SAR (\d+):(\d+)/.exec(rest);
        const sar =
          aspect && Number(aspect[1]) > 0 && Number(aspect[2]) > 0
            ? Number(aspect[1]) / Number(aspect[2])
            : 1;
        const rate = /([\d.]+)(k?) fps/.exec(rest);
        report.video = {
          codec,
          width: Math.max(1, Math.round(Number(size[1]) * sar)),
          height: Number(size[2]),
          frameRate: rate ? Number(rate[1]) * (rate[2] ? 1000 : 1) : null,
          rotation: null,
        };
        current = "video";
      } else if (type === "Audio" && !report.audio) {
        const layout = /(\d+) Hz, ([^,]+)/.exec(rest);
        report.audio = {
          codec,
          sampleRate: layout ? Number(layout[1]) : null,
          channels: channelLayout(layout?.[2]),
          bitrate: kilobits(/(\d+) kb\/s/.exec(rest)?.[1]),
        };
      }
      continue;
    }
    if (/^ {2}\S/.test(line)) current = null;
    const rotation =
      current === "video" && report.video
        ? /^ {4,6}(?:Display Matrix|displaymatrix): rotation of (-?[\d.]+) degrees/i.exec(
            line,
          )
        : null;
    if (rotation && report.video) {
      const degrees = Math.round(Number(rotation[1]));
      if (degrees % 360 !== 0) {
        report.video.rotation = degrees;
        if (Math.abs(degrees) % 180 === 90)
          report.video = {
            ...report.video,
            width: report.video.height,
            height: report.video.width,
          };
      }
    }
  }
  return { ...report, tags: AudioTagsReader.parse(lines, report.duration) };
}

/**
 * Describe the file at `source`, a descriptor path the caller opened and authorized, or null
 * when FFmpeg cannot read its container. Rejects as `runBounded` does: on its deadline, on
 * oversized output, or when `signal` aborts.
 */
async function probe(ffmpeg: string, source: string, signal: AbortSignal) {
  const output = await runBounded(
    [
      ffmpeg,
      "-nostdin",
      "-hide_banner",
      "-max_alloc",
      String(64 * 1024 * 1024),
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      // The poster renderer's containers, plus the standalone audio files it never draws.
      "mov,matroska,ogg,mp3,flac,wav,aac,avi,asf,flv,bink",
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
      `file:${source}`,
    ],
    {
      timeoutMs: 5_000,
      memoryBytes: 512 * 1024 * 1024,
      cpuSeconds: 3,
      // Tags print in full; a file with megabytes of them is not described.
      maxOutputBytes: 256 * 1024,
    },
    signal,
    "stderr",
  );
  return parse(new TextDecoder().decode(output));
}

export const MediaProbe = { parse, probe } as const;
