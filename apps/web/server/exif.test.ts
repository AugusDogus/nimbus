import { expect, test } from "bun:test";
import sharp, { type Exif as ExifTags } from "sharp";
import { Exif } from "./exif";

const photo = (exif: ExifTags) =>
  sharp({
    create: { width: 64, height: 48, channels: 3, background: "#336699" },
  })
    .withExif(exif)
    .jpeg()
    .toBuffer()
    .then(async (jpeg) => (await sharp(jpeg).metadata()).exif);

test("reads when, with what and where a photo was taken", async () => {
  const exif = await photo({
    IFD0: { Make: "Canon", Model: "Canon EOS R5" },
    IFD2: {
      DateTimeOriginal: "2026:07:30 19:42:05",
      OffsetTimeOriginal: "+02:00",
      ExposureTime: "1/250",
      FNumber: "8/1",
      ISOSpeedRatings: "100",
      FocalLength: "35/1",
      LensModel: "RF24-70mm F2.8",
    },
    IFD3: {
      GPSLatitudeRef: "S",
      GPSLatitude: "46/1 30/1 0/1",
      GPSLongitudeRef: "E",
      GPSLongitude: "7/1 57/1 3600/100",
    },
  });
  const facts = Exif.parse(exif);
  expect(facts).toEqual({
    taken: { local: "2026-07-30T19:42:05", offset: "+02:00" },
    camera: "Canon EOS R5",
    lens: "RF24-70mm F2.8",
    exposure: { seconds: 0.004, fNumber: 8, iso: 100, focalLength: 35 },
    place: { latitude: -46.5, longitude: 7.96 },
  });
});

test("joins a make the model does not repeat, and leaves out what is missing", async () => {
  const facts = Exif.parse(
    await photo({ IFD0: { Make: "SONY", Model: "ILCE-7M4" } }),
  );
  expect(facts.camera).toBe("SONY ILCE-7M4");
  expect(facts.taken).toBeNull();
  expect(facts.place).toBeNull();
  expect(facts.exposure).toEqual({
    seconds: null,
    fNumber: null,
    iso: null,
    focalLength: null,
  });
});

test("skips malformed blocks and offsets pointing outside them", () => {
  expect(Exif.parse(undefined).camera).toBeNull();
  expect(Exif.parse(new Uint8Array([1, 2, 3])).camera).toBeNull();
  // Little-endian TIFF whose first IFD holds one ASCII entry pointing far past the end.
  const block = new Uint8Array(26);
  const view = new DataView(block.buffer);
  block.set([0x49, 0x49]);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 1, true);
  view.setUint16(10, 0x010f, true);
  view.setUint16(12, 2, true);
  view.setUint32(14, 1000, true);
  view.setUint32(18, 0xfffffff0, true);
  expect(Exif.parse(block).camera).toBeNull();
});

test("never reports an impossible date", async () => {
  const facts = Exif.parse(
    await photo({ IFD2: { DateTimeOriginal: "0000:00:00 00:00:00" } }),
  );
  expect(facts.taken).toBeNull();
});
