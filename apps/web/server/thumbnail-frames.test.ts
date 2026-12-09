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

test("a frame announcing more than the limit is refused", () => {
  const reader = ThumbnailFrames.reader(16);
  expect(
    reader.push(
      ThumbnailFrames.request({ type: "bytes", bytes: new Uint8Array(17) }),
    ),
  ).toBeNull();
});
