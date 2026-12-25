import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { zipSync } from "fflate";
import { coverColour, epub } from "@/e2e/epub-files";
import { mobi } from "@/e2e/mobi-files";
import {
  epubRenderer,
  kindleRenderer,
  officeRenderer,
  pdfRenderer,
  runBounded,
  videoRenderer,
} from "./thumbnail-renderers";
import { fromVerifiedFile } from "./thumbnail-service";
import { ThumbnailMissing, ThumbnailTimeout } from "./thumbnails";

const pdftoppm = Bun.which("pdftoppm");
const ffmpeg = Bun.which("ffmpeg");
const bsdtar = Bun.which("bsdtar");
const signal = () => new AbortController().signal;
let root: string;

/** A one-page 400×200pt PDF with a filled rectangle, showing only `crop` of it when given. */
function pdf(crop?: string) {
  const content = "0.2 0.4 0.8 rg 20 20 360 160 re f";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] ${crop ? `/CropBox [${crop}] ` : ""}/Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-renderers-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("runBounded", () => {
  test("kills a process at its deadline", async () => {
    const started = performance.now();
    await expect(
      runBounded(
        ["sleep", "5"],
        {
          timeoutMs: 200,
          memoryBytes: 2 ** 28,
          cpuSeconds: 1,
          maxOutputBytes: 10,
        },
        signal(),
      ),
    ).rejects.toBeInstanceOf(ThumbnailTimeout);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("rejects output beyond the cap", async () => {
    await expect(
      runBounded(
        ["yes"],
        {
          timeoutMs: 2_000,
          memoryBytes: 2 ** 28,
          cpuSeconds: 1,
          maxOutputBytes: 1024,
        },
        signal(),
      ),
    ).rejects.toThrow(/yes exited/);
  });

  test("stops when the requester aborts", async () => {
    const controller = new AbortController();
    const running = runBounded(
      ["sleep", "5"],
      {
        timeoutMs: 5_000,
        memoryBytes: 2 ** 28,
        cpuSeconds: 1,
        maxOutputBytes: 10,
      },
      controller.signal,
    );
    controller.abort();
    await expect(running).rejects.toBeDefined();
  });
});

describe.skipIf(!pdftoppm)("PDF thumbnails (requires pdftoppm)", () => {
  test("a decoder process reads the file through a descriptor opened without following symlinks", async () => {
    const previousRoot = process.env.NIMBUS_DATA_ROOT;
    const drive = path.join(root, "drive");
    process.env.NIMBUS_DATA_ROOT = drive;
    try {
      await mkdir(path.join(drive, "docs"), { recursive: true });
      await writeFile(path.join(drive, "docs/page.pdf"), pdf());
      // A folder swapped for a symlink after its path was checked.
      await symlink(path.join(drive, "docs"), path.join(drive, "swapped"));
      const render = fromVerifiedFile(pdfRenderer(pdftoppm ?? ""));
      const output = await render(path.join(drive, "docs/page.pdf"), signal());
      expect(await sharp(output).metadata()).toMatchObject({ format: "webp" });
      await expect(
        render(path.join(drive, "swapped/page.pdf"), signal()),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
      else process.env.NIMBUS_DATA_ROOT = previousRoot;
    }
  });

  test("renders the first page within the thumbnail size", async () => {
    const file = path.join(root, "page.pdf");
    await writeFile(file, pdf());
    const output = await pdfRenderer(pdftoppm ?? "")(file, signal());
    expect(await sharp(output).metadata()).toMatchObject({
      format: "webp",
      width: 256,
      height: 128,
    });
  });

  test("draws only the part of the page its crop box shows", async () => {
    const file = path.join(root, "cropped.pdf");
    await writeFile(file, pdf("50 20 130 180"));
    const output = await pdfRenderer(pdftoppm ?? "")(file, signal());
    expect(await sharp(output).metadata()).toMatchObject({
      width: 128,
      height: 256,
    });
  });

  test("fails on input that is not a PDF", async () => {
    const file = path.join(root, "fake.pdf");
    await writeFile(file, "not a pdf");
    await expect(pdfRenderer(pdftoppm ?? "")(file, signal())).rejects.toThrow();
  });
});

describe.skipIf(!ffmpeg)("video thumbnails (requires ffmpeg)", () => {
  for (const [name, codec] of [
    ["clip.mp4", "mpeg4"],
    ["short.webm", "libvpx-vp9"],
    // Formats browsers cannot play, whose frame is their preview.
    ["clip.avi", "msmpeg4"],
    ["clip.wmv", "wmv2"],
    ["clip.flv", "flv"],
  ] as const)
    test(`extracts a frame from ${name}`, async () => {
      const file = path.join(root, name);
      const duration = name.startsWith("short") ? "0.4" : "2";
      const made = Bun.spawnSync([
        ffmpeg ?? "",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc=size=640x360:rate=10:duration=${duration}`,
        "-c:v",
        codec,
        "-y",
        file,
      ]);
      expect(made.exitCode).toBe(0);
      const output = sharp(await videoRenderer(ffmpeg ?? "")(file, signal()));
      // The frame's own shape, with no letterboxing: a preview sizes its poster from it.
      expect(await output.metadata()).toMatchObject({
        format: "webp",
        width: 256,
        height: 144,
      });
      const { data } = await output
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(data[3]).toBe(255);
      expect(data[data.byteLength - 1]).toBe(255);
    });

  // Shown as a player shows them: stretched by their pixel shape, turned by their rotation.
  for (const [name, input, output, size] of [
    [
      "anamorphic.mp4",
      ["-vf", "setsar=64/45"],
      [],
      { width: 256, height: 144 },
    ],
    [
      "rotated.mp4",
      [],
      ["-display_rotation", "90"],
      { width: 144, height: 256 },
    ],
  ] as const)
    test(`keeps the displayed shape of ${name}`, async () => {
      const plain = path.join(root, `plain-${name}`);
      const file = path.join(root, name);
      const run = (args: readonly string[]) =>
        Bun.spawnSync([ffmpeg ?? "", "-v", "error", "-y", ...args]).exitCode;
      expect(
        run([
          "-f",
          "lavfi",
          "-i",
          `testsrc=size=${name === "anamorphic.mp4" ? "720x576" : "640x360"}:rate=10:duration=2`,
          ...input,
          "-c:v",
          "mpeg4",
          plain,
        ]),
      ).toBe(0);
      expect(run([...output, "-i", plain, "-c", "copy", file])).toBe(0);
      expect(
        await sharp(
          await videoRenderer(ffmpeg ?? "")(file, signal()),
        ).metadata(),
      ).toMatchObject(size);
    });

  test("fails on input that is not a video", async () => {
    const file = path.join(root, "fake.mp4");
    await writeFile(file, "not a video");
    await expect(videoRenderer(ffmpeg ?? "")(file, signal())).rejects.toThrow();
  });
});

describe.skipIf(!bsdtar || !Bun.which("prlimit"))("officeRenderer", () => {
  const picture = (format: "png" | "jpeg") =>
    sharp({
      create: {
        width: 120,
        height: 160,
        channels: 3,
        background: { r: 51, g: 102, b: 204 },
      },
    })
      [format]()
      .toBuffer();

  test("draws an Office or OpenDocument package's own thumbnail", async () => {
    for (const [name, files] of [
      ["Deck.pptx", { "docProps/thumbnail.jpeg": await picture("jpeg") }],
      ["Notes.odt", { "Thumbnails/thumbnail.png": await picture("png") }],
    ] as const) {
      const file = path.join(root, name);
      await writeFile(
        file,
        zipSync({
          "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
          ...Object.fromEntries(
            Object.entries(files).map(([entry, bytes]) => [
              entry,
              new Uint8Array(bytes),
            ]),
          ),
        }),
      );
      const thumbnail = await officeRenderer(bsdtar ?? "")(file, signal());
      const { width, height, format } = await sharp(thumbnail).metadata();
      expect({ width, height, format }).toEqual({
        width: 120,
        height: 160,
        format: "webp",
      });
    }
  });

  test("says a package without one, or a file that is not one, has none", async () => {
    const plain = path.join(root, "Plain.docx");
    await writeFile(
      plain,
      zipSync({ "word/document.xml": new TextEncoder().encode("<w/>") }),
    );
    const fake = path.join(root, "Fake.docx");
    await writeFile(fake, "Not a package\n");
    for (const file of [plain, fake])
      await expect(
        officeRenderer(bsdtar ?? "")(file, signal()),
      ).rejects.toBeInstanceOf(ThumbnailMissing);
  });
});

describe.skipIf(!bsdtar || !Bun.which("prlimit"))("epubRenderer", () => {
  test("draws a book's cover picture, and says a book without one has none", async () => {
    const book = path.join(root, "Book.epub");
    await writeFile(book, await epub());
    const thumbnail = await epubRenderer(book, signal());
    const image = sharp(thumbnail);
    const { width, height, format } = await image.metadata();
    expect({ width, height, format }).toEqual({
      width: 171,
      height: 256,
      format: "webp",
    });
    const { dominant } = await image.stats();
    expect(Math.abs(dominant.r - coverColour.r)).toBeLessThan(24);
    const bare = path.join(root, "Bare.epub");
    await writeFile(bare, await epub({ cover: "none" }));
    await expect(epubRenderer(bare, signal())).rejects.toBeInstanceOf(
      ThumbnailMissing,
    );
  });
});

describe.skipIf(!Bun.which("prlimit"))("kindleRenderer", () => {
  test("draws a MOBI or AZW3 book's cover, and says a book without one has none", async () => {
    for (const format of ["mobi", "azw3"] as const) {
      const book = path.join(root, `Book.${format}`);
      await writeFile(book, await mobi({ format }));
      const thumbnail = await kindleRenderer(book, signal());
      const image = sharp(thumbnail);
      const { width, height, format: type } = await image.metadata();
      expect({ width, height, type }).toEqual({
        width: 171,
        height: 256,
        type: "webp",
      });
      const { dominant } = await image.stats();
      expect(Math.abs(dominant.r - coverColour.r)).toBeLessThan(24);
    }
    const bare = path.join(root, "Bare.mobi");
    await writeFile(bare, await mobi({ cover: "none" }));
    await expect(kindleRenderer(bare, signal())).rejects.toBeInstanceOf(
      ThumbnailMissing,
    );
  });
});
