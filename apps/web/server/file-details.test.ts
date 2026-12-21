import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { utimes } from "node:fs/promises";
import sharp from "sharp";
import { mobi } from "@/e2e/mobi-files";
import { openTestDrive, type TestDrive } from "./drive-testing";
import { FileDetails } from "./file-details";

let drive: TestDrive;
beforeEach(async () => {
  FileDetails.forgetForTest();
  drive = await openTestDrive();
});
afterEach(async () => {
  await drive.close();
});

const prlimit = Bun.which("prlimit") !== null;

test.skipIf(!prlimit)(
  "a photo's place is kept apart from its details, and a new version is read again",
  async () => {
    const absolute = drive.absolute("photo.jpg");
    await sharp({
      create: { width: 300, height: 200, channels: 3, background: "#558855" },
    })
      .withExif({
        IFD0: { Make: "Nikon", Model: "Z 6" },
        IFD3: {
          GPSLatitudeRef: "N",
          GPSLatitude: "10/1 0/1 0/1",
          GPSLongitudeRef: "W",
          GPSLongitude: "20/1 30/1 0/1",
        },
      })
      .jpeg()
      .toFile(absolute);
    const read = await FileDetails.of("photo.jpg", absolute);
    expect(read.details).toMatchObject({
      kind: "image",
      width: 300,
      height: 200,
      camera: "Nikon Z 6",
      hasPlace: true,
    });
    expect(JSON.stringify(read.details)).not.toContain("latitude");
    expect(read.place).toEqual({ latitude: 10, longitude: -20.5 });

    await sharp({
      create: { width: 40, height: 30, channels: 3, background: "#000000" },
    })
      .jpeg()
      .toFile(absolute);
    await utimes(absolute, new Date(), new Date(Date.now() + 5_000));
    const again = await FileDetails.of("photo.jpg", absolute);
    expect(again.details).toMatchObject({
      width: 40,
      height: 30,
      hasPlace: false,
    });
    expect(again.place).toBeNull();
  },
);

test.skipIf(!prlimit)(
  "a photo that cannot be read has no details, and the next photo still does",
  async () => {
    const photo = await sharp({
      create: { width: 64, height: 48, channels: 3, background: "#204060" },
    })
      .png()
      .toBuffer();
    await Bun.write(drive.absolute("broken.png"), photo.subarray(0, 20));
    await Bun.write(drive.absolute("photo.png"), photo);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        (await FileDetails.of("broken.png", drive.absolute("broken.png")))
          .details,
      ).toEqual({ kind: "none" });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    expect(
      (await FileDetails.of("photo.png", drive.absolute("photo.png"))).details,
    ).toMatchObject({ kind: "image", width: 64, height: 48 });
  },
);

test.skipIf(!Bun.which("ffmpeg") || !prlimit)(
  "a video's details come from its headers",
  async () => {
    const absolute = drive.absolute("clip.webm");
    expect(
      spawnSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x120:rate=12:duration=1",
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        absolute,
      ]).status,
    ).toBe(0);
    const { details } = await FileDetails.of("clip.webm", absolute);
    expect(details).toMatchObject({
      kind: "video",
      width: 160,
      height: 120,
      frameRate: 12,
      videoCodec: "vp9",
    });
  },
);

test("a Kindle book's title, author, cover and protection come from its headers, and a damaged one has none of the first three", async () => {
  for (const format of ["mobi", "azw3"] as const) {
    const name = `Novel.${format}`;
    await Bun.write(
      drive.absolute(name),
      await mobi({ format, title: "A Tale", author: "Someone" }),
    );
    expect((await FileDetails.of(name, drive.absolute(name))).details).toEqual({
      kind: "book",
      title: "A Tale",
      author: "Someone",
      cover: true,
      protection: "none",
    });
  }
  await Bun.write(
    drive.absolute("Locked.azw3"),
    await mobi({ format: "azw3", title: "Locked", encryption: 2 }),
  );
  expect(
    (await FileDetails.of("Locked.azw3", drive.absolute("Locked.azw3")))
      .details,
  ).toMatchObject({ kind: "book", title: "Locked", protection: "protected" });
  // A damaged book has no title, author or cover, and nothing says whether it is protected.
  await drive.write("Broken.mobi", "not a book at all, only words");
  expect(
    (await FileDetails.of("Broken.mobi", drive.absolute("Broken.mobi")))
      .details,
  ).toEqual({
    kind: "book",
    title: null,
    author: null,
    cover: false,
    protection: "unknown",
  });
});

test("other kinds have nothing to read", async () => {
  await drive.write("archive.img", "bytes");
  expect(
    (await FileDetails.of("archive.img", drive.absolute("archive.img")))
      .details,
  ).toEqual({ kind: "none" });
});
