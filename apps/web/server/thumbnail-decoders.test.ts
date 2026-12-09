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
