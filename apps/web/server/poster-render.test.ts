import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { PosterRender } from "./poster-render";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-poster-render-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const prlimit = Bun.which("prlimit") !== null;

/** The poster of the image at `file`, drawn through a freshly opened descriptor. */
async function render(file: string) {
  const handle = await open(file, "r");
  try {
    return {
      fd: handle.fd,
      result: await PosterRender.master(
        "image",
        { handle, stats: await handle.stat() },
        new AbortController().signal,
      ),
    };
  } finally {
    await handle.close();
  }
}

/** The source size of the image at `file`, drawn through a freshly opened descriptor. */
async function drawn(file: string) {
  const { fd, result } = await render(file);
  if (result.kind !== "ready") throw new Error(`not drawn: ${result.kind}`);
  return { fd, source: result.master.source };
}

test.skipIf(!prlimit)(
  "a descriptor number reused for another file draws that file, not the earlier one",
  async () => {
    const first = path.join(root, "first.tif");
    const second = path.join(root, "second.tif");
    for (const [file, width, height] of [
      [first, 300, 200],
      [second, 500, 100],
    ] as const)
      await sharp({
        create: { width, height, channels: 3, background: "#806040" },
      })
        .tiff({ tile: true })
        .toFile(file);
    const a = await drawn(first);
    const b = await drawn(second);
    // The same /proc name both times: only libvips' cache could confuse them.
    expect(b.fd).toBe(a.fd);
    expect(a.source).toEqual({ width: 300, height: 200 });
    expect(b.source).toEqual({ width: 500, height: 100 });
  },
);

test.skipIf(!prlimit)(
  "an image is drawn upright on white, as large as a poster may be",
  async () => {
    const file = path.join(root, "turned.jpg");
    await sharp({
      create: { width: 4000, height: 3000, channels: 3, background: "#204060" },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(file);
    const { result } = await render(file);
    if (result.kind !== "ready") throw new Error(result.kind);
    expect(result.master.source).toEqual({ width: 3000, height: 4000 });
    expect(result.master.size).toEqual({ width: 1920, height: 2560 });
    expect(await sharp(result.master.jpeg).metadata()).toMatchObject({
      format: "jpeg",
      width: 1920,
      height: 2560,
    });

    const clear = path.join(root, "clear.png");
    await sharp({
      create: { width: 20, height: 10, channels: 4, background: "#00000000" },
    })
      .png()
      .toFile(clear);
    const flat = await render(clear);
    if (flat.result.kind !== "ready") throw new Error(flat.result.kind);
    const { data } = await sharp(flat.result.master.jpeg)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(Math.min(...data)).toBeGreaterThan(250);
  },
);

test.skipIf(!prlimit)(
  "a truncated image fails in its decoder, and the next poster is still drawn",
  async () => {
    const whole = await sharp({
      create: { width: 640, height: 480, channels: 3, background: "#806040" },
    })
      .jpeg()
      .toBuffer();
    const truncated = path.join(root, "truncated.jpg");
    await Bun.write(truncated, whole.subarray(0, whole.byteLength / 2));
    const { result } = await render(truncated);
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(String(result.cause)).toContain("The image could not be decoded");

    const next = path.join(root, "next.jpg");
    await Bun.write(next, whole);
    expect((await drawn(next)).source).toEqual({ width: 640, height: 480 });
  },
);
