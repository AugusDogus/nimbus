import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { MediaProbe } from "./media-probe";

const phoneClip = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'file:/proc/1/fd/20':
  Metadata:
    major_brand     : isom
    comment         : Stream #0:9: Video: fake, 9999x9999, 999 fps
  Duration: 00:01:02.50, start: 0.000000, bitrate: 15871 kb/s
  Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(bt709, progressive), 1920x1080, 15600 kb/s, 29.97 fps, 29.97 tbr, 600 tbn (default)
    Metadata:
      handler_name    : Core Media Video
    Side data:
      Display Matrix: rotation of -90.00 degrees
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 256 kb/s (default)
    Metadata:
      handler_name    : Core Media Audio
At least one output file must be specified
`;

test("reads a phone clip's length, upright size, frame rate, codecs and rotation", () => {
  expect(MediaProbe.parse(phoneClip)).toEqual({
    duration: 62.5,
    tags: {
      title: null,
      artist: null,
      album: null,
      audiobook: false,
      cover: false,
      chapters: [],
    },
    bitrate: 15_871_000,
    video: {
      codec: "hevc",
      width: 1080,
      height: 1920,
      frameRate: 29.97,
      rotation: -90,
    },
    audio: {
      codec: "aac",
      sampleRate: 48000,
      channels: "stereo",
      bitrate: 256_000,
    },
  });
});

test("shows anamorphic frames at their display width", () => {
  const report = MediaProbe.parse(`Input #0, matroska,webm, from 'file:x':
  Duration: N/A, start: 0.000000, bitrate: N/A
  Stream #0:0: Video: mpeg4, yuv420p, 720x480 [SAR 32:27 DAR 16:9], 25 fps, 25 tbr, 1k tbn
`);
  expect(report?.video).toMatchObject({ width: 853, height: 480 });
  expect(report?.duration).toBeNull();
  expect(report?.bitrate).toBeNull();
  expect(report?.audio).toBeNull();
});

test("names one or two channels without a layout mono and stereo, and keeps other counts", () => {
  const audio = (channels: string) =>
    MediaProbe.parse(`Input #0, wav, from 'file:x':
  Duration: 00:00:03.00, bitrate: 1411 kb/s
  Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 44100 Hz, ${channels}, s16, 1411 kb/s
`)?.audio?.channels;
  expect(audio("1 channels")).toBe("mono");
  expect(audio("2 channels")).toBe("stereo");
  expect(audio("3 channels")).toBe("3 channels");
  expect(audio("5.1(side)")).toBe("5.1(side)");
});

test("is null when FFmpeg could not open the input", () => {
  expect(
    MediaProbe.parse(
      "file:/proc/1/fd/3: Invalid data found when processing input\n",
    ),
  ).toBeNull();
});

const ffmpeg = Bun.which("ffmpeg");
const limited = Bun.which("prlimit") !== null;
const directory = await mkdtemp("/var/tmp/nimbus-media-probe-");
afterAll(() => rm(directory, { recursive: true, force: true }));

test.skipIf(!ffmpeg || !limited)(
  "probes a real file through the bounded FFmpeg",
  async () => {
    const file = path.join(directory, "clip.webm");
    expect(
      spawnSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x240:rate=10:duration=2",
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        file,
      ]).status,
    ).toBe(0);
    const started = performance.now();
    const report = await MediaProbe.probe(
      ffmpeg ?? "ffmpeg",
      file,
      new AbortController().signal,
    );
    const took = performance.now() - started;
    expect(report?.video).toMatchObject({
      codec: "vp9",
      width: 320,
      height: 240,
      frameRate: 10,
    });
    expect(report?.duration).toBeCloseTo(2, 1);
    // One header read: well under the 5 second deadline.
    expect(took).toBeLessThan(2_000);
  },
);

for (const format of [
  {
    extension: "mp3",
    codec: "mp3",
    args: ["-c:a", "libmp3lame", "-b:a", "128k"],
  },
  { extension: "flac", codec: "flac", args: ["-c:a", "flac"] },
  { extension: "wav", codec: "pcm_s16le", args: ["-c:a", "pcm_s16le"] },
])
  test.skipIf(!ffmpeg || !limited)(
    `probes a standalone ${format.extension} file's length, codec and channels`,
    async () => {
      const file = path.join(directory, `tone.${format.extension}`);
      expect(
        spawnSync("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100:duration=3",
          "-ac",
          "2",
          ...format.args,
          file,
        ]).status,
      ).toBe(0);
      const report = await MediaProbe.probe(
        ffmpeg ?? "ffmpeg",
        file,
        new AbortController().signal,
      );
      expect(report?.video).toBeNull();
      expect(report?.audio).toMatchObject({
        codec: format.codec,
        sampleRate: 44100,
        channels: "stereo",
      });
      expect(report?.duration).toBeCloseTo(3, 0);
    },
  );

test("reads book and chapter tags separately and bounds invalid chapter times", () => {
  const report =
    MediaProbe.parse(`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'file:/proc/1/fd/20':
  Metadata:
    title           : Winter Trail
    artist          : Ada
    genre           : Audiobook
  Duration: 01:01:00.00, start: 0.000000, bitrate: 44 kb/s
  Chapters:
    Chapter #0:0: start 0.000000, end 30.500000
      Metadata:
        title           : The beginning
    Chapter #0:1: start 30.500000, end 4000.000000
    Chapter #0:2: start 2.000000, end 20.000000
      Metadata:
        title           : Out of order
    Chapter #0:3: start 3660.000000, end 4000.000000
  Stream #0:0[0x1](und): Audio: aac (LC), 8000 Hz, mono
  Stream #0:2[0x0]: Video: mjpeg (Baseline), 240x240 (attached pic)
    Metadata:
      title           : Front`);
  expect(report?.tags).toEqual({
    title: "Winter Trail",
    artist: "Ada",
    album: null,
    audiobook: true,
    cover: true,
    chapters: [
      { title: "The beginning", start: 0, end: 30.5 },
      { title: "Chapter 2", start: 30.5, end: 3660 },
    ],
  });
});
