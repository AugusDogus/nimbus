/**
 * The few EXIF facts a photo's details show, read from the EXIF block sharp extracts (an
 * optional "Exif\0\0" prefix, then a TIFF structure). Only the tags below are read, every
 * offset is checked against the block, and anything malformed is skipped: a photo's EXIF is
 * untrusted input. A whole-library parser would read every tag, maker notes included, for these.
 */

/** When the photo was taken, as the camera's clock showed it, and that clock's UTC offset if recorded. */
export type TakenAt = {
  /** `YYYY-MM-DDTHH:MM:SS`, wall time without a zone. */
  local: string;
  /** Such as `+02:00`, or null when the camera did not record one. */
  offset: string | null;
};

export type Exposure = {
  /** Shutter time in seconds. */
  seconds: number | null;
  fNumber: number | null;
  iso: number | null;
  /** Focal length in millimetres. */
  focalLength: number | null;
};

/** Degrees, positive north and east. */
export type Place = { latitude: number; longitude: number };

export type ExifFacts = {
  taken: TakenAt | null;
  camera: string | null;
  lens: string | null;
  exposure: Exposure;
  place: Place | null;
};

const TAG = {
  make: 0x010f,
  model: 0x0110,
  exifIfd: 0x8769,
  gpsIfd: 0x8825,
  exposureTime: 0x829a,
  fNumber: 0x829d,
  iso: 0x8827,
  taken: 0x9003,
  takenOffset: 0x9011,
  focalLength: 0x920a,
  lensMake: 0xa433,
  lensModel: 0xa434,
  latitudeRef: 1,
  latitude: 2,
  longitudeRef: 3,
  longitude: 4,
} as const;

/** Bytes per value of each TIFF field type Nimbus reads. */
const typeSize: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  7: 1, // UNDEFINED
  9: 4, // SLONG
  10: 8, // SRATIONAL
  13: 4, // IFD
};

const maxEntries = 512;
const maxText = 128;

type Entry = { type: number; count: number; at: number };

function tiffOf(block: Uint8Array) {
  const prefix = [0x45, 0x78, 0x69, 0x66, 0, 0]; // "Exif\0\0"
  const start = prefix.every((byte, index) => block[index] === byte) ? 6 : 0;
  const view = new DataView(block.buffer, block.byteOffset + start);
  if (view.byteLength < 8) return null;
  const order = view.getUint16(0);
  const little = order === 0x4949 ? true : order === 0x4d4d ? false : null;
  if (little === null || view.getUint16(2, little) !== 42) return null;
  return { view, little, first: view.getUint32(4, little) };
}

type Tiff = NonNullable<ReturnType<typeof tiffOf>>;

/** The entries of the IFD at `offset`, by tag, where each value lies wholly inside the block. */
function readIfd({ view, little }: Tiff, offset: number) {
  const entries = new Map<number, Entry>();
  if (offset < 8 || offset + 2 > view.byteLength) return entries;
  const count = Math.min(view.getUint16(offset, little), maxEntries);
  for (let index = 0; index < count; index++) {
    const position = offset + 2 + index * 12;
    if (position + 12 > view.byteLength) break;
    const tag = view.getUint16(position, little);
    const type = view.getUint16(position + 2, little);
    const valueCount = view.getUint32(position + 4, little);
    const size = typeSize[type];
    if (size === undefined || valueCount === 0) continue;
    const bytes = size * valueCount;
    const at = bytes <= 4 ? position + 8 : view.getUint32(position + 8, little);
    if (at + bytes > view.byteLength) continue;
    entries.set(tag, { type, count: valueCount, at });
  }
  return entries;
}

function text({ view }: Tiff, entry: Entry | undefined) {
  if (entry?.type !== 2) return null;
  let value = "";
  for (let index = 0; index < Math.min(entry.count, maxText); index++) {
    const byte = view.getUint8(entry.at + index);
    if (byte === 0) break;
    value += String.fromCharCode(byte);
  }
  // ASCII by the standard; anything else, or control characters, is not shown.
  value = value.replace(/[^\x20-\x7e]/g, "").trim();
  return value || null;
}

function numbers({ view, little }: Tiff, entry: Entry | undefined) {
  if (!entry) return [];
  const values: number[] = [];
  for (let index = 0; index < Math.min(entry.count, 8); index++) {
    switch (entry.type) {
      case 3:
        values.push(view.getUint16(entry.at + index * 2, little));
        break;
      case 4:
        values.push(view.getUint32(entry.at + index * 4, little));
        break;
      case 5:
      case 10: {
        const at = entry.at + index * 8;
        const signed = entry.type === 10;
        const top = signed
          ? view.getInt32(at, little)
          : view.getUint32(at, little);
        const bottom = signed
          ? view.getInt32(at + 4, little)
          : view.getUint32(at + 4, little);
        if (bottom !== 0) values.push(top / bottom);
        break;
      }
    }
  }
  return values.filter(Number.isFinite);
}

const positive = (value: number | undefined) =>
  value !== undefined && value > 0 ? value : null;

/** `2026:07:30 19:42:05` as `2026-07-30T19:42:05`, or null for an unset or impossible date. */
function takenAt(value: string | null, offset: string | null): TakenAt | null {
  const match = value
    ? /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(value)
    : null;
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  if (
    year === undefined ||
    year < 1800 ||
    month === undefined ||
    month < 1 ||
    month > 12 ||
    day === undefined ||
    day < 1 ||
    day > 31 ||
    hour === undefined ||
    hour > 23 ||
    minute === undefined ||
    minute > 59 ||
    second === undefined ||
    second > 60
  )
    return null;
  const [date, time] = match[0].split(" ");
  return {
    local: `${date?.replaceAll(":", "-")}T${time}`,
    offset: offset && /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : null,
  };
}

/** Degrees from EXIF's degrees, minutes and seconds, signed by its reference letter. */
function coordinate(
  parts: number[],
  reference: string | null,
  negative: string,
  limit: number,
) {
  const [degrees, minutes = 0, seconds = 0] = parts;
  if (degrees === undefined) return null;
  const value = degrees + minutes / 60 + seconds / 3600;
  if (!Number.isFinite(value) || value > limit) return null;
  return reference?.toUpperCase() === negative ? -value : value;
}

/** "Canon" and "Canon EOS R5" as "Canon EOS R5"; "SONY" and "ILCE-7M4" as "SONY ILCE-7M4". */
function cameraName(make: string | null, model: string | null) {
  if (make && model)
    return model
      .toLowerCase()
      .startsWith(make.toLowerCase().split(" ")[0] ?? "")
      ? model
      : `${make} ${model}`;
  return model ?? make;
}

const empty: ExifFacts = {
  taken: null,
  camera: null,
  lens: null,
  exposure: { seconds: null, fNumber: null, iso: null, focalLength: null },
  place: null,
};

function parse(block: Uint8Array | undefined): ExifFacts {
  if (!block || block.byteLength < 8) return empty;
  const tiff = tiffOf(block);
  if (!tiff) return empty;
  const main = readIfd(tiff, tiff.first);
  const pointer = (tag: number) => {
    const entry = main.get(tag);
    return entry && (entry.type === 4 || entry.type === 13)
      ? tiff.view.getUint32(entry.at, tiff.little)
      : null;
  };
  const exifAt = pointer(TAG.exifIfd);
  const gpsAt = pointer(TAG.gpsIfd);
  const exif =
    exifAt === null ? new Map<number, Entry>() : readIfd(tiff, exifAt);
  const gps = gpsAt === null ? new Map<number, Entry>() : readIfd(tiff, gpsAt);

  const lensMake = text(tiff, exif.get(TAG.lensMake));
  const lensModel = text(tiff, exif.get(TAG.lensModel));
  const latitude = coordinate(
    numbers(tiff, gps.get(TAG.latitude)),
    text(tiff, gps.get(TAG.latitudeRef)),
    "S",
    90,
  );
  const longitude = coordinate(
    numbers(tiff, gps.get(TAG.longitude)),
    text(tiff, gps.get(TAG.longitudeRef)),
    "W",
    180,
  );
  return {
    taken: takenAt(
      text(tiff, exif.get(TAG.taken)),
      text(tiff, exif.get(TAG.takenOffset)),
    ),
    camera: cameraName(
      text(tiff, main.get(TAG.make)),
      text(tiff, main.get(TAG.model)),
    ),
    lens: lensModel ?? lensMake,
    exposure: {
      seconds: positive(numbers(tiff, exif.get(TAG.exposureTime))[0]),
      fNumber: positive(numbers(tiff, exif.get(TAG.fNumber))[0]),
      iso: positive(numbers(tiff, exif.get(TAG.iso))[0]),
      focalLength: positive(numbers(tiff, exif.get(TAG.focalLength))[0]),
    },
    // Null Island (0, 0) is what cameras without a fix often write.
    place:
      latitude !== null &&
      longitude !== null &&
      (latitude !== 0 || longitude !== 0)
        ? { latitude, longitude }
        : null,
  };
}

export const Exif = { parse } as const;
