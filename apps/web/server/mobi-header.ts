import * as Effect from "effect/Effect";
import { io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { FileSignature, type SignatureId } from "@/lib/file-signature";
import type { OpenedArchive } from "./archive-contents";
import { previewPromise } from "./preview-runtime";

/**
 * What a Kindle book (MOBI or AZW3) says about itself, read from its headers on the server: the
 * PalmDB header and record list, then record 0, which holds the PalmDOC header (with the
 * encryption field), the MOBI header, the EXTH records and the full name. Books are hostile:
 * every count, offset and length is checked against the file and the record it sits in, and a
 * book whose headers disagree with themselves has no facts, rather than being read past them.
 * Whether it is copy-protected is kept apart from the rest: once record 0 says its text is
 * encrypted, no damage after that field makes it less so. A combination book holds a second,
 * KF8, rendition from the record its EXTH boundary (121) names, which a reader shows in place
 * of record 0's; the book is protected when either rendition says so.
 */

/** The PalmDB header: a 32-byte name, attributes and dates, type and creator, then the count. */
const palmHeaderBytes = 78;
/** Record 0 holds only headers and the title, a few kilobytes in a real book. */
const maxHeaderRecordBytes = 1024 * 1024;
/** EXTH records one book may have; real books have a few dozen. */
const maxExthRecords = 1024;
const maxCoverBytes = 16 * 1024 * 1024;
/** Bytes of one title or author decoded; longer strings are cut there first. */
const maxTextBytes = 4096;
/** Longest title or author kept, in characters. */
const maxText = 500;
/** The MOBI header's fields read here end at the EXTH flags, 132 bytes into record 0. */
const minMobiHeaderLength = 132 - 16;
const none = 0xffffffff;

/**
 * Whether the book's text is encrypted, so copy-protected and never decrypted: `unknown` when
 * the headers that would say are damaged, so no reader should be started for it unasked.
 */
export type Protection = "none" | "protected" | "unknown";

export type MobiFacts = {
  title: string | null;
  author: string | null;
  /** The cover picture's record, when EXTH names one and the record list holds it. */
  cover: number | null;
  protection: Protection;
};

/** Where each record starts and ends in the file. */
export type Records = readonly { start: number; end: number }[];

export type MobiRead =
  | { type: "ready"; facts: MobiFacts; records: Records }
  | {
      type: "damaged";
      reason: string;
      protection: Exclude<Protection, "none">;
    };

const damaged = (
  reason: string,
  protection: Exclude<Protection, "none"> = "unknown",
): MobiRead => ({ type: "damaged", reason, protection });

const latin = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/** Text as a title or name shows: entities decoded, spaces joined, trimmed and capped. */
function shown(text: string) {
  const joined = text
    .replace(
      /&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/gi,
      (_, name: string) => {
        const lower = name.toLowerCase();
        if (lower.startsWith("#x"))
          return safeCode(Number.parseInt(lower.slice(2), 16));
        if (lower.startsWith("#"))
          return safeCode(Number.parseInt(lower.slice(1), 10));
        return (
          { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[lower] ?? ""
        );
      },
    )
    .replace(/\s+/g, " ")
    .trim();
  return joined === "" ? null : joined.slice(0, maxText);
}

const safeCode = (code: number) =>
  code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
    ? String.fromCodePoint(code)
    : "";

/** The record list after the PalmDB header, or why it cannot be trusted. */
function recordList(size: number, header: Uint8Array, list: Uint8Array) {
  const count = new DataView(header.buffer, header.byteOffset).getUint16(76);
  if (list.byteLength !== count * 8) return "the record list is cut short";
  const view = new DataView(list.buffer, list.byteOffset, list.byteLength);
  const starts = Array.from({ length: count }, (_, n) => view.getUint32(n * 8));
  const listEnd = palmHeaderBytes + count * 8;
  const records: { start: number; end: number }[] = [];
  for (const [n, start] of starts.entries()) {
    const end = starts[n + 1] ?? size;
    if (start < listEnd || start > end || end > size)
      return `record ${n} lies outside the file or before the one ahead of it`;
    records.push({ start, end });
  }
  return records;
}

type Exth = {
  title: string | null;
  authors: string[];
  cover: number | null;
  thumbnail: number | null;
  /** A combination book's KF8 record 0. */
  boundary: number | null;
};

/** The EXTH records at `at` in record 0, all within `limit`, or why not. */
function readExth(
  record: Uint8Array,
  at: number,
  decode: (bytes: Uint8Array) => string,
): Exth | string {
  const view = new DataView(
    record.buffer,
    record.byteOffset,
    record.byteLength,
  );
  if (at + 12 > record.byteLength) return "the EXTH header lies past record 0";
  if (latin(record.subarray(at, at + 4)) !== "EXTH")
    return "the EXTH header has no magic";
  const length = view.getUint32(at + 4);
  const count = view.getUint32(at + 8);
  if (length < 12 || at + length > record.byteLength)
    return "the EXTH header claims more than record 0 holds";
  if (count > maxExthRecords) return `the EXTH header claims ${count} records`;
  const found: Exth = {
    title: null,
    authors: [],
    cover: null,
    thumbnail: null,
    boundary: null,
  };
  let authors = 0;
  let next = at + 12;
  for (let n = 0; n < count; n++) {
    if (next + 8 > at + length) return `EXTH record ${n} lies past its header`;
    const type = view.getUint32(next);
    const size = view.getUint32(next + 4);
    if (size < 8 || next + size > at + length)
      return `EXTH record ${n} claims more than its header holds`;
    const data = record.subarray(next + 8, next + size);
    const text = () => decode(data.subarray(0, maxTextBytes));
    if (type === 100 && authors <= maxText * 4) {
      const author = shown(text());
      if (author !== null) {
        found.authors.push(author);
        authors += author.length + 2;
      }
    } else if (type === 503) found.title = shown(text());
    else if ((type === 201 || type === 202) && data.byteLength === 4) {
      const offset = view.getUint32(next + 8);
      if (offset !== none) found[type === 201 ? "cover" : "thumbnail"] = offset;
    } else if (type === 121 && data.byteLength === 4) {
      const boundary = view.getUint32(next + 8);
      if (boundary !== none) found.boundary = boundary;
    }
    next += size;
  }
  return found;
}

/**
 * The facts of the book of `size` bytes read through `readAt`. Reads at most the PalmDB header,
 * its record list and record 0, each checked before the next is asked for.
 */
async function parse(
  size: number,
  readAt: (position: number, length: number) => Promise<Uint8Array>,
): Promise<MobiRead> {
  if (size < palmHeaderBytes)
    return damaged("the file is shorter than a PalmDB header");
  const header = await readAt(0, palmHeaderBytes);
  if (header.byteLength !== palmHeaderBytes)
    return damaged("the PalmDB header is cut short");
  if (latin(header.subarray(60, 68)) !== "BOOKMOBI")
    return damaged("the PalmDB header is not a MOBI book's");
  const count = new DataView(header.buffer, header.byteOffset).getUint16(76);
  if (count === 0) return damaged("the book has no records");
  if (palmHeaderBytes + count * 8 > size)
    return damaged("the record list runs past the file");
  const records = recordList(
    size,
    header,
    await readAt(palmHeaderBytes, count * 8),
  );
  if (typeof records === "string") return damaged(records);
  const first = records[0];
  if (!first) return damaged("the book has no records");
  const length = first.end - first.start;
  if (length > maxHeaderRecordBytes)
    return damaged(`record 0 is ${length} bytes`);
  const record = await readAt(first.start, length);
  if (record.byteLength !== length) return damaged("record 0 is cut short");
  if (length < 16) return damaged("record 0 is shorter than a PalmDOC header");
  const view = new DataView(
    record.buffer,
    record.byteOffset,
    record.byteLength,
  );
  const encrypted = view.getUint16(12) !== 0;
  /** Damage past the encryption field leaves an encrypted book protected. */
  const broken = (reason: string) =>
    damaged(reason, encrypted ? "protected" : "unknown");
  if (length < 16 + minMobiHeaderLength)
    return broken("record 0 is shorter than a MOBI header");
  if (latin(record.subarray(16, 20)) !== "MOBI")
    return broken("record 0 has no MOBI header");
  const mobiLength = view.getUint32(20);
  if (mobiLength < minMobiHeaderLength || 16 + mobiLength > length)
    return broken(`the MOBI header claims ${mobiLength} bytes`);
  const encoding = view.getUint32(28);
  const decoder = new TextDecoder(encoding === 1252 ? "windows-1252" : "utf-8");
  const decode = (bytes: Uint8Array) => decoder.decode(bytes);
  const nameOffset = view.getUint32(84);
  const nameLength = view.getUint32(88);
  if (nameOffset > length || nameLength > length - nameOffset)
    return broken("the full name lies outside record 0");
  const exth =
    view.getUint32(128) & 0x40
      ? readExth(record, 16 + mobiLength, decode)
      : null;
  if (typeof exth === "string") return broken(exth);
  const firstImage = view.getUint32(108);
  const offset = exth?.cover ?? exth?.thumbnail ?? null;
  const cover =
    offset === null || firstImage === none ? null : firstImage + offset;
  const coverRecord = cover === null ? undefined : records[cover];
  // The KF8 rendition's own PalmDOC encryption field, when the record holds one.
  const kf8 = exth?.boundary == null ? undefined : records[exth.boundary];
  const kf8Field =
    kf8 && kf8.end - kf8.start >= 14 ? await readAt(kf8.start + 12, 2) : null;
  // A KF8 record whose field cannot be read whole cannot say it is unencrypted.
  const kf8Protection: Protection =
    kf8 === undefined
      ? "none"
      : kf8Field?.byteLength !== 2
        ? "unknown"
        : kf8Field[0] !== 0 || kf8Field[1] !== 0
          ? "protected"
          : "none";
  const name = shown(
    decode(
      record.subarray(
        nameOffset,
        nameOffset + Math.min(nameLength, maxTextBytes),
      ),
    ),
  );
  return {
    type: "ready",
    records,
    facts: {
      title: exth?.title ?? name,
      author: exth?.authors.length ? shown(exth.authors.join(", ")) : null,
      cover:
        cover !== null &&
        coverRecord &&
        coverRecord.end - coverRecord.start <= maxCoverBytes
          ? cover
          : null,
      protection: encrypted ? "protected" : kf8Protection,
    },
  };
}

/** `readAt` over an opened file: as many of the bytes asked for as the file has. */
const readerOf =
  (file: OpenedArchive) => async (position: number, length: number) => {
    const buffer = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await file.handle.read(
        buffer,
        read,
        length - read,
        position + read,
      );
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return buffer.subarray(0, read);
  };

/** The book's headers. A damaged book reads as `damaged`; a failure to read the file fails. */
const read = Effect.fn("MobiHeader.read")(function* (
  file: OpenedArchive,
): Effect.fn.Return<MobiRead, DriveFailure> {
  return yield* io("read book headers", () =>
    parse(file.stats.size, readerOf(file)),
  );
});

/** Pictures thumbnails are drawn from, as their bytes name them. */
const coverSignatures: ReadonlySet<SignatureId> = new Set([
  "jpeg",
  "png",
  "gif",
  "webp",
]);

/**
 * The cover picture's bytes, or null when the book names none, or names one whose bytes are not
 * a JPEG, PNG, GIF or WebP picture.
 */
const cover = Effect.fn("MobiHeader.cover")(function* (file: OpenedArchive) {
  const found = yield* read(file);
  if (found.type !== "ready" || found.facts.cover === null) return null;
  const record = found.records[found.facts.cover];
  if (!record) return null;
  const bytes = yield* io("read book cover", () =>
    readerOf(file)(record.start, record.end - record.start),
  );
  return bytes.byteLength === record.end - record.start &&
    coverSignatures.has(FileSignature.identify(bytes, "").id)
    ? bytes
    : null;
});

export const MobiHeader = {
  maxExthRecords,
  maxHeaderRecordBytes,
  parse,
  read: previewPromise(read),
  cover: previewPromise(cover),
} as const;

export const MobiHeaderEffects = { read, cover } as const;
