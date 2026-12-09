import { expect, test } from "bun:test";
import { ThumbnailFrames } from "./thumbnail-frames";

const join = (...parts: Uint8Array[]) => {
  const joined = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
};

test("frames split across chunks at any point read back whole, in order", () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, index) => index % 251);
  const stream = join(
    ThumbnailFrames.request({ type: "path", path: "/proc/1/fd/7" }),
    ThumbnailFrames.request({ type: "bytes", bytes }),
  );
  for (const size of [1, 2, 3, 5, 64, stream.byteLength]) {
    const reader = ThumbnailFrames.reader(1024);
    const frames: { type: number; payload: Uint8Array }[] = [];
    for (let offset = 0; offset < stream.byteLength; offset += size)
      frames.push(
        ...(reader.push(stream.subarray(offset, offset + size)) ?? []),
      );
    expect(
      frames.map(({ type, payload }) =>
        ThumbnailFrames.parseRequest(type, payload),
      ),
    ).toEqual([
      { type: "path", path: "/proc/1/fd/7" },
      { type: "bytes", bytes },
    ]);
  }
});

const roundTrip = (encoded: Uint8Array) => {
  const [frame] = ThumbnailFrames.reader(1024).push(encoded) ?? [];
  if (!frame) throw new Error("No frame was read.");
  return frame;
};

test("header requests and replies read back as sent", () => {
  const request = {
    type: "header",
    input: { type: "path", path: "/proc/1/fd/9" },
  } as const;
  const sent = roundTrip(ThumbnailFrames.request(request));
  expect(ThumbnailFrames.parseRequest(sent.type, sent.payload)).toEqual(
    request,
  );
  const exif = new TextEncoder().encode("Exif\0\0");
  for (const header of [
    { width: 4000, height: 3000, orientation: 6, exif },
    { width: 1, height: 1, orientation: 1, exif: null },
  ]) {
    const reply = roundTrip(ThumbnailFrames.reply({ type: "header", header }));
    expect(ThumbnailFrames.parseReply(reply.type, reply.payload)).toEqual({
      type: "header",
      header,
    });
  }
});

test("a header reply with no size or an unknown orientation is malformed", () => {
  for (const header of [
    { width: 0, height: 10, orientation: 1, exif: null },
    { width: 10, height: 10, orientation: 9, exif: null },
  ]) {
    const reply = roundTrip(ThumbnailFrames.reply({ type: "header", header }));
    expect(ThumbnailFrames.parseReply(reply.type, reply.payload)).toBeNull();
  }
});

test("poster requests and picture replies read back as sent", () => {
  const request = {
    type: "poster",
    input: { type: "bytes", bytes: Uint8Array.of(1, 2, 3) },
    box: { width: 1920, height: 3840 },
    quality: 80,
  } as const;
  const sent = roundTrip(ThumbnailFrames.request(request));
  expect(ThumbnailFrames.parseRequest(sent.type, sent.payload)).toEqual(
    request,
  );
  const picture = {
    type: "picture",
    bytes: Uint8Array.of(0xff, 0xd8),
    size: { width: 1920, height: 1080 },
    source: { width: 3840, height: 2160 },
  } as const;
  const reply = roundTrip(ThumbnailFrames.reply(picture));
  expect(ThumbnailFrames.parseReply(reply.type, reply.payload)).toEqual(
    picture,
  );
  const empty = roundTrip(
    ThumbnailFrames.reply({ ...picture, bytes: new Uint8Array() }),
  );
  expect(ThumbnailFrames.parseReply(empty.type, empty.payload)).toBeNull();
});

test("frame requests read back as sent, and only with as many pixels as their size", () => {
  const request = {
    type: "frame",
    pixels: new Uint8Array((2 + 1) * 3 * 4),
    size: { width: 2, height: 3 },
    box: { width: 256, height: 256 },
    encoding: { format: "webp", quality: 75 },
  } as const;
  const sent = roundTrip(ThumbnailFrames.request(request));
  expect(ThumbnailFrames.parseRequest(sent.type, sent.payload)).toEqual(
    request,
  );
  const short = roundTrip(
    ThumbnailFrames.request({ ...request, pixels: new Uint8Array(8) }),
  );
  expect(ThumbnailFrames.parseRequest(short.type, short.payload)).toBeNull();
});

test("a reply answers only the kind of request it was sent for", () => {
  const header = {
    type: "header",
    input: { type: "path", path: "/a" },
  } as const;
  const thumbnail = { type: "thumbnail", webp: new Uint8Array(1) } as const;
  expect(ThumbnailFrames.answers(header, thumbnail)).toBe(false);
  expect(
    ThumbnailFrames.answers(header, { type: "failed", message: "Broken." }),
  ).toBe(true);
  expect(ThumbnailFrames.answers({ type: "path", path: "/a" }, thumbnail)).toBe(
    true,
  );
});

test("a frame announcing more than the limit is refused", () => {
  const reader = ThumbnailFrames.reader(16);
  expect(
    reader.push(
      ThumbnailFrames.request({ type: "bytes", bytes: new Uint8Array(17) }),
    ),
  ).toBeNull();
});
