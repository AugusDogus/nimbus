import {
  BufferSource,
  Input,
  MP4,
  QTFF,
  MATROSKA,
  UrlSource,
} from "mediabunny";
import { segmentSeconds } from "@/lib/video-preview";

function openVideo(url: string) {
  const input = new Input({
    formats: [MP4, QTFF, MATROSKA],
    source: new UrlSource(new URL(url, location.href), {
      maxCacheSize: 2 * 1024 * 1024,
      parallelism: 1,
      handleUnhandledError: close,
      getRetryDelay: () => null,
      requestInit: { mode: "same-origin", redirect: "error" },
    }),
  });
  function close() {
    input.dispose();
  }
  return input;
}

// Chrome can report successful playback with an audio clock and no picture
// for AVC High 10, High 4:2:2 and High 4:4:4 Predictive.
export async function needsConversion(url: string, signal: AbortSignal) {
  const input = openVideo(url);
  const close = () => input.dispose();
  signal.addEventListener("abort", close, { once: true });
  try {
    const video = await input.getPrimaryVideoTrack();
    const codec = await video?.getCodecParameterString();
    return !!codec && /^avc[13]\.(6e|7a|f4)/i.test(codec);
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

async function segmentType(bytes: ArrayBuffer) {
  const input = new Input({ formats: [MP4], source: new BufferSource(bytes) });
  try {
    if (!(await input.getPrimaryVideoTrack()))
      throw new Error("No picture in the converted video.");
    return await input.getMimeType();
  } finally {
    input.dispose();
  }
}

async function read(
  url: string,
  part: number,
  version: string | null,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ part: String(part) });
  if (version) params.set("v", version);
  const response = await fetch(`${url}&${params}`, {
    signal,
    cache: "no-store",
  });
  const current = response.headers.get("X-Nimbus-Version");
  if (!response.ok || !current || (version !== null && current !== version))
    throw new Error("The video segment is unavailable.");
  return {
    version: current,
    duration: Number(response.headers.get("X-Nimbus-Duration")),
    bytes: await response.arrayBuffer(),
  };
}

function contains(ranges: TimeRanges, time: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= time + 0.05 && ranges.end(i) > time) return true;
  }
  return false;
}

export function playConverted(
  video: HTMLVideoElement,
  stream: { original: string } | { endpoint: string },
  source: MediaSource,
  position: number,
  onReady: () => void,
  onFailure: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const objectUrl = URL.createObjectURL(source);
  let buffer: SourceBuffer | undefined;
  let pending: AbortController | undefined;
  let requested = -1;
  let appended = -1;
  let duration = 0;
  let version: string | null = null;
  const fail = () => {
    if (signal.aborted) return;
    controller.abort();
    onFailure();
  };

  const local = "original" in stream ? openVideo(stream.original) : null;
  async function convertPart(part: number, signal: AbortSignal) {
    if (!local) throw new Error("Missing video source.");
    const { convert } = await import("./video-conversion");
    return convert(local, part, signal);
  }
  const append = async (part: number, job: AbortController) => {
    const segment =
      "endpoint" in stream
        ? await read(stream.endpoint, part, version, job.signal)
        : await convertPart(part, job.signal);
    if (job.signal.aborted) return;
    if (!buffer) {
      const mime = await segmentType(segment.bytes);
      if (job.signal.aborted) return;
      duration = segment.duration;
      if (!Number.isFinite(duration) || duration <= 0) return fail();
      version = segment.version;
      buffer = source.addSourceBuffer(mime);
      buffer.addEventListener("error", fail, { signal });
      buffer.addEventListener("updateend", pump, { signal });
      source.duration = duration;
      if (position > 0) video.currentTime = position;
    }
    buffer.timestampOffset = part * segmentSeconds;
    buffer.appendBuffer(segment.bytes);
    appended = part;
    pending = undefined;
  };

  // One request at a time, plus one segment ahead during playback. The browser
  // may evict coded frames itself, so its buffered ranges are authoritative.
  function pump() {
    if (signal.aborted || source.readyState === "closed" || buffer?.updating)
      return;
    const time = video.readyState === 0 ? position : video.currentTime;
    const current = Math.floor(time / segmentSeconds);
    let part = current;
    if (buffer) {
      if (time >= duration) return;
      // A short last frame or audio priming can leave the end just outside
      // the buffered range. Never fetch that same fragment in a loop.
      if (appended === current && (current + 1) * segmentSeconds >= duration) {
        if (source.readyState === "open") source.endOfStream();
        return;
      }
      if (
        buffer.buffered.length &&
        buffer.buffered.start(0) < (current - 3) * segmentSeconds
      ) {
        buffer.remove(0, (current - 2) * segmentSeconds);
        return;
      }
      if (contains(buffer.buffered, time)) {
        onReady();
        if ((current + 1) * segmentSeconds >= duration) {
          if (source.readyState === "open") source.endOfStream();
          return;
        }
        if (video.paused) return;
        part++;
        if (
          contains(
            buffer.buffered,
            Math.min(duration - 0.001, (part + 0.5) * segmentSeconds),
          )
        )
          return;
      }
    }
    if (pending && requested === part) return;
    if (appended === part) {
      if (part === current) fail();
      return;
    }
    pending?.abort();
    const job = new AbortController();
    pending = job;
    requested = part;
    // A device slower than real time cannot keep the next fragment ready.
    const timeout = local ? setTimeout(fail, segmentSeconds * 1000) : undefined;
    job.signal.addEventListener("abort", () => clearTimeout(timeout), {
      once: true,
    });
    void append(part, job)
      .catch(() => {
        if (!job.signal.aborted) fail();
      })
      .finally(() => clearTimeout(timeout));
  }

  source.addEventListener("sourceopen", pump, { signal });
  for (const event of ["timeupdate", "seeking", "play", "waiting"])
    video.addEventListener(event, pump, { signal });
  signal.addEventListener("abort", () => pending?.abort(), { once: true });
  video.src = objectUrl;
  return () => {
    controller.abort();
    local?.dispose();
    URL.revokeObjectURL(objectUrl);
  };
}
