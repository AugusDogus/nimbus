import {
  BufferTarget,
  Conversion,
  type Input,
  Mp4OutputFormat,
  Output,
} from "mediabunny";
import { segmentSeconds } from "@/lib/video-preview";

// Reuse the input's range cache across seeks. Only the requested fragment is
// encoded, and AAC packets can pass through even without an AAC encoder.
export async function convert(input: Input, part: number, signal: AbortSignal) {
  const video = await input.getPrimaryVideoTrack();
  const duration = await input.getDurationFromMetadata();
  if (!video || !duration || !(await video.canDecode()))
    throw new Error("The browser cannot decode this video.");
  const width = await video.getDisplayWidth();
  const height = await video.getDisplayHeight();
  const scale = Math.min(1, 1280 / width, 720 / height);
  const start = part * segmentSeconds;
  const target = new BufferTarget();
  signal.throwIfAborted();
  const conversion = await Conversion.init({
    input,
    output: new Output({
      format: new Mp4OutputFormat({ fastStart: "fragmented" }),
      target,
    }),
    tracks: "primary",
    trim: { start, end: start + segmentSeconds },
    video: {
      codec: "avc",
      frameRate: 30,
      forceTranscode: true,
      width: 2 * Math.floor((width * scale) / 2),
      height: 2 * Math.floor((height * scale) / 2),
      // Render the full rectangle through an 8-bit canvas. Passing High 10
      // frames directly to the encoder fails on some WebCodecs implementations.
      crop: { left: 0, top: 0, width, height },
      fit: "contain",
      allowTransformationMetadata: false,
    },
    audio: { codec: "aac" },
    tags: {},
    showWarnings: false,
  });
  if (
    signal.aborted ||
    !conversion.isValid ||
    conversion.discardedTracks.length
  ) {
    await conversion.cancel();
    throw new Error("The browser cannot convert all video and audio tracks.");
  }
  const cancel = () => void conversion.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await conversion.execute();
    if (!target.buffer) throw new Error("Conversion produced no video.");
    return { bytes: target.buffer, duration, version: null };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
