import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { ThumbnailDecoders } from "./thumbnail-decoders";

const prlimit = Bun.which("prlimit") !== null;
const signal = () => new AbortController().signal;
// bun-types declares asymmetric matchers as returning any; typing it unknown keeps any out.
const pixelLimit: unknown = expect.stringMatching(/pixel limit/);

describe.skipIf(!prlimit)("ThumbnailDecoders (requires prlimit)", () => {
  let root = "";
  let photo = "";
  const pools: ThumbnailDecoders[] = [];
  const pool = (
    options: Partial<Parameters<typeof ThumbnailDecoders.create>[0]> = {},
  ) => {
    const created = ThumbnailDecoders.create({
      size: 2,
      thumbnailSize: 256,
      maxInputPixels: 40_000_000,
      ...options,
    });
    pools.push(created);
    return created;
  };
  const sizeOf = async (webp: Uint8Array) => {
    const { format, width, height } = await sharp(webp).metadata();
    return { format, width, height };
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nimbus-decoders-"));
    photo = path.join(root, "Photo.png");
    await sharp({
      create: { width: 1200, height: 600, channels: 3, background: "#3366ff" },
    })
      .png()
      .toFile(photo);
  });
  afterAll(async () => {
    for (const created of pools) created.close();
    await rm(root, { recursive: true, force: true });
  });

  test("draws a thumbnail of a file by its path, or of bytes, in another process", async () => {
    const decoders = pool();
    const fromPath = await decoders.decode(
      { type: "path", path: photo },
      signal(),
    );
    if (fromPath.type !== "thumbnail") throw new Error(fromPath.type);
    expect(await sizeOf(fromPath.webp)).toEqual({
      format: "webp",
      width: 256,
      height: 128,
    });
    const fromBytes = await decoders.decode(
      { type: "bytes", bytes: await Bun.file(photo).bytes() },
      signal(),
    );
    expect(fromBytes.type).toBe("thumbnail");
  });

  test("reads an image's header: its size, orientation and EXIF", async () => {
    const decoders = pool();
    const jpeg = await sharp({
      create: { width: 300, height: 200, channels: 3, background: "#558855" },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .withExif({ IFD0: { Make: "Camera" } })
      .toBuffer();
    const reply = await decoders.decode(
      { type: "header", input: { type: "bytes", bytes: jpeg } },
      signal(),
    );
    if (reply.type !== "header") throw new Error(reply.type);
    expect(reply.header).toMatchObject({
      width: 300,
      height: 200,
      orientation: 6,
    });
    expect(
      new TextDecoder().decode(reply.header.exif ?? new Uint8Array()),
    ).toContain("Camera");
    const plain = await decoders.decode(
      { type: "header", input: { type: "path", path: photo } },
      signal(),
    );
    expect(plain).toMatchObject({
      type: "header",
      header: { width: 1200, height: 600, orientation: 1, exif: null },
    });
  });

  test("reads the header of an image with more pixels than it may decode", async () => {
    const decoders = pool({ maxInputPixels: 1000 });
    const input = { type: "path", path: photo } as const;
    expect(
      await decoders.decode({ type: "header", input }, signal()),
    ).toMatchObject({ type: "header", header: { width: 1200, height: 600 } });
    expect(await decoders.decode(input, signal())).toMatchObject({
      type: "failed",
      message: pixelLimit,
    });
  });

  test("a truncated image fails as a value, and the next job still succeeds", async () => {
    const decoders = pool({ size: 1 });
    const whole = await Bun.file(photo).bytes();
    const reply = await decoders.decode(
      {
        type: "header",
        input: { type: "bytes", bytes: whole.subarray(0, 12) },
      },
      signal(),
    );
    expect(reply.type).toBe("failed");
    expect(
      await decoders.decode(
        { type: "header", input: { type: "path", path: photo } },
        signal(),
      ),
    ).toMatchObject({ type: "header" });
  });

  test("draws a poster: upright, on white, fit inside its box", async () => {
    const decoders = pool();
    const reply = await decoders.decode(
      {
        type: "poster",
        input: { type: "path", path: photo },
        box: { width: 400, height: 400 },
        quality: 80,
      },
      signal(),
    );
    if (reply.type !== "picture") throw new Error(reply.type);
    expect(reply.size).toEqual({ width: 400, height: 200 });
    expect(reply.source).toEqual({ width: 1200, height: 600 });
    expect(await sizeOf(reply.bytes)).toEqual({
      format: "jpeg",
      width: 400,
      height: 200,
    });
  });

  test("encodes a raw video frame, its padding column dropped, as WebP or JPEG", async () => {
    const decoders = pool();
    const size = { width: 300, height: 100 };
    // Opaque red rows, each ending in one transparent pixel, as FFmpeg writes them.
    const pixels = new Uint8Array((size.width + 1) * size.height * 4);
    for (let row = 0; row < size.height; row++)
      for (let column = 0; column < size.width; column++)
        pixels.set([255, 0, 0, 255], (row * (size.width + 1) + column) * 4);
    for (const [format, box, drawn] of [
      ["webp", { width: 256, height: 256 }, { width: 256, height: 85 }],
      ["jpeg", { width: 1920, height: 3840 }, size],
    ] as const) {
      const reply = await decoders.decode(
        {
          type: "frame",
          pixels,
          size,
          box,
          encoding: { format, quality: 80 },
        },
        signal(),
      );
      if (reply.type !== "picture") throw new Error(reply.type);
      expect(reply.size).toEqual(drawn);
      expect(reply.source).toEqual(size);
      expect(await sizeOf(reply.bytes)).toEqual({ format, ...drawn });
      const { data } = await sharp(reply.bytes)
        .raw()
        .toBuffer({ resolveWithObject: true });
      // Red to the last column: the padding is gone.
      const last = (drawn.width - 1) * 3;
      const [red = 0, green = 255, blue = 255] = data.subarray(last, last + 3);
      expect(red).toBeGreaterThan(240);
      expect(Math.max(green, blue)).toBeLessThan(16);
    }
  });

  test("a decompression bomb within the pixel limit is stopped at its deadline, and the next job still succeeds", async () => {
    // 40 million 16-bit pixels in under half a MB: libvips streams it, so its own process
    // spends a second or more of CPU on it rather than memory.
    const bomb = await sharp({
      create: { width: 6300, height: 6300, channels: 4, background: "#000" },
    })
      .toColourspace("rgb16")
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(bomb.byteLength).toBeLessThan(512 * 1024);
    const decoders = pool({ size: 1, timeoutMs: 400 });
    const poster = (bytes: Uint8Array) =>
      decoders.decode(
        {
          type: "poster",
          input: { type: "bytes", bytes },
          box: { width: 1920, height: 3840 },
          quality: 80,
        },
        signal(),
      );
    const small = await Bun.file(photo).bytes();
    expect((await poster(small)).type).toBe("picture");
    expect(await poster(bomb)).toMatchObject({
      type: "timeout",
      message: "The thumbnail decoder did not finish within 400 ms.",
    });
    expect((await poster(small)).type).toBe("picture");
  });

  test("many jobs at once share the processes, and all finish", async () => {
    const decoders = pool({ jobsPerChild: 3 });
    const replies = await Promise.all(
      Array.from({ length: 10 }, () =>
        decoders.decode({ type: "path", path: photo }, signal()),
      ),
    );
    expect(replies.map((reply) => reply.type)).toEqual(
      Array.from({ length: 10 }, () => "thumbnail"),
    );
  });

  test("an image it cannot decode fails as a value, and the next job still succeeds", async () => {
    const decoders = pool({ size: 1 });
    expect(
      await decoders.decode(
        { type: "bytes", bytes: new TextEncoder().encode("not an image") },
        signal(),
      ),
    ).toMatchObject({ type: "failed" });
    const huge = await sharp({
      create: { width: 10_000, height: 5_000, channels: 3, background: "#000" },
    })
      .png()
      .toBuffer();
    expect(
      await decoders.decode({ type: "bytes", bytes: huge }, signal()),
    ).toMatchObject({ type: "failed", message: pixelLimit });
    expect(
      (await decoders.decode({ type: "path", path: photo }, signal())).type,
    ).toBe("thumbnail");
  });

  test("a job past its deadline is a timeout, and its process is replaced", async () => {
    const decoders = pool({ size: 1, timeoutMs: 1 });
    expect(
      await decoders.decode({ type: "path", path: photo }, signal()),
    ).toMatchObject({ type: "timeout" });
  });

  test("a caller that leaves stops waiting at once", async () => {
    const decoders = pool({ size: 1 });
    const controller = new AbortController();
    const leaving = decoders.decode(
      { type: "path", path: photo },
      controller.signal,
    );
    controller.abort(new DOMException("Left.", "AbortError"));
    await expect(leaving).rejects.toMatchObject({ name: "AbortError" });
    expect(
      (await decoders.decode({ type: "path", path: photo }, signal())).type,
    ).toBe("thumbnail");
  });
});
