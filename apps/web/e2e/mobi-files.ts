import sharp from "sharp";
import { coverColour } from "./epub-files";

/**
 * Small Kindle books generated here, so no real book is ever committed: a MOBI 6 book (`.mobi`)
 * of HTML split by page breaks, with a guide naming its contents, or a KF8 book (`.azw3`) of
 * XHTML skeletons and fragments with a style sheet flow. Text is stored uncompressed. Records
 * are laid out as the format has them: record 0 (PalmDOC, MOBI and EXTH headers and the full
 * name), the text, then pictures, then for KF8 the index and FDST records.
 */

/** Sentences enough to fill several pages of a phone's screen. */
const prose = (chapter: number) =>
  Array.from(
    { length: 24 },
    (_, index) =>
      `<p>Paragraph ${index + 1} of chapter ${chapter}. The river ran slowly past the mill, and the boats waited at the landing for the morning tide to lift them clear of the mud.</p>`,
  ).join("\n");

export type MobiFixture = {
  /** `mobi`: a MOBI 6 book; `azw3`: a KF8 book. */
  format?: "mobi" | "azw3";
  title?: string;
  author?: string;
  /** How EXTH names the cover: its cover offset (201), only a thumbnail (202), or neither. */
  cover?: "cover" | "thumbnail" | "none";
  chapters?: number;
  /** Markup put at the start of the first chapter, as written. */
  firstChapter?: string;
  /** A KF8 book's style sheet flow, linked from every chapter. */
  css?: string;
  /** The PalmDOC header's encryption field: 0 for none, 2 for Mobipocket DRM. */
  encryption?: number;
  /** Bytes appended to the book, after its last record, to make it larger. */
  padding?: number;
};

const ascii = (text: string) => new TextEncoder().encode(text);

function concat(parts: readonly Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const u32 = (value: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
};

/** A forward variable-length number, as index entries hold them: the last byte is flagged. */
function varlen(value: number) {
  const groups = [value & 0x7f];
  for (let rest = value >>> 7; rest > 0; rest >>>= 7)
    groups.unshift(rest & 0x7f);
  groups[groups.length - 1] = (groups.at(-1) ?? 0) | 0x80;
  return Uint8Array.from(groups);
}

type Tag = { tag: number; values: number; mask: number };

/**
 * An index (INDX) as two records: its header with the tag table, and one record of `entries`,
 * each a name and its tags' values. Every tag holds one group of `values` numbers.
 */
function index(
  tags: readonly Tag[],
  entries: readonly { name: string; values: readonly number[] }[],
) {
  const tagx = concat([
    ascii("TAGX"),
    u32(12 + 4 * (tags.length + 1)),
    u32(1),
    ...tags.map(({ tag, values, mask }) =>
      Uint8Array.from([tag, values, mask, 0]),
    ),
    Uint8Array.from([0, 0, 0, 1]),
  ]);
  const control = tags.reduce((byte, { mask }) => byte | (mask & -mask), 0);
  const header = (length: number, idxt: number, count: number) => {
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    bytes.set(ascii("INDX"), 0);
    view.setUint32(4, length);
    view.setUint32(20, idxt);
    view.setUint32(24, count);
    view.setUint32(28, 65001);
    view.setUint32(52, 0);
    return bytes;
  };
  const first = concat([header(192, 0, 1), tagx]);
  const bodies = entries.map(({ name, values }) =>
    concat([
      Uint8Array.from([name.length]),
      ascii(name),
      Uint8Array.from([control]),
      ...values.map(varlen),
    ]),
  );
  const start = 192;
  const offsets: number[] = [];
  let at = start;
  for (const body of bodies) {
    offsets.push(at);
    at += body.length;
  }
  const idxt = concat([
    ascii("IDXT"),
    ...offsets.map((offset) => {
      const bytes = new Uint8Array(2);
      new DataView(bytes.buffer).setUint16(0, offset);
      return bytes;
    }),
  ]);
  const data = concat([header(192, at, entries.length), ...bodies, idxt]);
  return [first, data];
}

/** The EXTH header holding `records`, padded to four bytes. */
function exth(records: readonly [number, Uint8Array][]) {
  const body = concat(
    records.map(([type, data]) =>
      concat([u32(type), u32(8 + data.length), data]),
    ),
  );
  const length = 12 + body.length;
  const padding = (4 - (length % 4)) % 4;
  return concat([
    ascii("EXTH"),
    u32(length),
    u32(records.length),
    body,
    new Uint8Array(padding),
  ]);
}

/** The text of a MOBI 6 book, with `filepos` links from its contents to each chapter. */
function mobi6Text(chapters: number, firstChapter: string) {
  const position = (n: number) => `__${String(n).padStart(8, "0")}`;
  const toc = `<h2>Contents</h2>${Array.from(
    { length: chapters },
    (_, index) =>
      `<p><a filepos=${position(index + 1)}>Chapter ${index + 1}</a></p>`,
  ).join("")}`;
  const parts = [
    `<html><head><guide><reference type="toc" title="Contents" filepos="${position(0)}"/><reference type="text" title="Start" filepos="${position(1)}"/></guide></head><body>`,
    toc,
    ...Array.from(
      { length: chapters },
      (_, index) =>
        `<mbp:pagebreak/><h1>Chapter ${index + 1}</h1>${index === 0 ? firstChapter : ""}<p>Picture <img recindex="00001"/></p>${prose(index + 1)}`,
    ),
    "</body></html>",
  ];
  let text = parts.join("");
  const encoder = new TextEncoder();
  // Each placeholder is ten bytes, as its byte offset is.
  const at = (marker: string) =>
    encoder.encode(text.slice(0, text.indexOf(marker))).length;
  const starts = [
    at("<h2>Contents"),
    ...Array.from({ length: chapters }, (_, index) =>
      at(`<mbp:pagebreak/><h1>Chapter ${index + 1}<`),
    ),
  ];
  starts.forEach((start, n) => {
    text = text.replaceAll(position(n), String(start).padStart(10, "0"));
  });
  return encoder.encode(text);
}

/** A KF8 book's text: one skeleton and one fragment per chapter, then the style sheet flow. */
function kf8Text(chapters: number, firstChapter: string, css: string) {
  const encoder = new TextEncoder();
  const skeletons: { offset: number; length: number; insert: number }[] = [];
  const fragments: { insert: number; length: number }[] = [];
  const parts: Uint8Array[] = [];
  let at = 0;
  for (let n = 1; n <= chapters; n++) {
    const head = encoder.encode(
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${n}</title><link rel="stylesheet" type="text/css" href="kindle:flow:0001?mime=text/css"/></head><body aid="${n - 1}">`,
    );
    const tail = encoder.encode("</body></html>");
    const fragment = encoder.encode(
      `<div aid="f${n}"><h1>Chapter ${n}</h1>${n === 1 ? firstChapter : ""}<p>Picture <img src="kindle:embed:0001?mime=image/png"/></p>${prose(n)}</div>`,
    );
    skeletons.push({
      offset: at,
      length: head.length + tail.length,
      insert: at + head.length,
    });
    fragments.push({ insert: at + head.length, length: fragment.length });
    parts.push(head, tail, fragment);
    at += head.length + tail.length + fragment.length;
  }
  const html = at;
  const sheet = encoder.encode(css);
  parts.push(sheet);
  return {
    text: concat(parts),
    skeletons,
    fragments,
    flows: [
      [0, html],
      [html, html + sheet.length],
    ] as const,
  };
}

/** A Kindle book, generated: see `MobiFixture` for its parts. */
export async function mobi({
  format = "mobi",
  title = "The Mill on the River",
  author = "A. Writer",
  cover = "cover",
  chapters = 3,
  firstChapter = "",
  css = "p { text-indent: 1em; }",
  encryption = 0,
  padding = 0,
}: MobiFixture = {}) {
  const kf8 = format === "azw3";
  const png = new Uint8Array(
    await sharp({
      create: { width: 300, height: 450, channels: 3, background: coverColour },
    })
      .png()
      .toBuffer(),
  );
  const built = kf8 ? kf8Text(chapters, firstChapter, css) : null;
  const text = built ? built.text : mobi6Text(chapters, firstChapter);
  const textRecords: Uint8Array[] = [];
  for (let at = 0; at < text.length; at += 4096)
    textRecords.push(text.subarray(at, at + 4096));
  const firstImage = 1 + textRecords.length;
  // Pictures: the cover, then the same picture again as its thumbnail.
  const pictures = [png, png];
  const tailStart = firstImage + pictures.length;
  const tail: Uint8Array[] = [];
  let skel = 0xffffffff;
  let frag = 0xffffffff;
  let fdst = 0xffffffff;
  if (built) {
    frag = tailStart;
    tail.push(
      ...index(
        [
          { tag: 2, values: 1, mask: 0x01 },
          { tag: 4, values: 1, mask: 0x02 },
          { tag: 6, values: 2, mask: 0x0c },
        ],
        built.fragments.map((fragment, n) => ({
          name: String(fragment.insert).padStart(10, "0"),
          values: [0, n, 0, fragment.length],
        })),
      ),
    );
    skel = tailStart + tail.length;
    tail.push(
      ...index(
        [
          { tag: 1, values: 1, mask: 0x03 },
          { tag: 6, values: 2, mask: 0x0c },
        ],
        built.skeletons.map((skeleton, n) => ({
          name: `SKEL${String(n).padStart(10, "0")}`,
          values: [1, skeleton.offset, skeleton.length],
        })),
      ),
    );
    fdst = tailStart + tail.length;
    tail.push(
      concat([
        ascii("FDST"),
        u32(12),
        u32(built.flows.length),
        ...built.flows.flatMap(([start, end]) => [u32(start), u32(end)]),
      ]),
    );
  }
  tail.push(Uint8Array.from([0xe9, 0x8e, 0x0d, 0x0a]));

  const name = ascii(title);
  const extended = exth([
    [100, new TextEncoder().encode(author)],
    [503, new TextEncoder().encode(title)],
    ...(cover === "cover" ? [[201, u32(0)] as [number, Uint8Array]] : []),
    ...(cover !== "none" ? [[202, u32(1)] as [number, Uint8Array]] : []),
  ]);
  const headerLength = 264;
  const record0 = new Uint8Array(
    16 + headerLength + extended.length + name.length + 2,
  );
  const view = new DataView(record0.buffer);
  view.setUint16(0, 1); // no compression
  view.setUint32(4, text.length);
  view.setUint16(8, textRecords.length);
  view.setUint16(10, 4096);
  view.setUint16(12, encryption);
  record0.set(ascii("MOBI"), 16);
  view.setUint32(20, headerLength);
  view.setUint32(24, 2);
  view.setUint32(28, 65001);
  view.setUint32(32, 1234);
  view.setUint32(36, kf8 ? 8 : 6);
  view.setUint32(80, firstImage);
  view.setUint32(84, 16 + headerLength + extended.length);
  view.setUint32(88, name.length);
  view.setUint8(95, 9);
  view.setUint32(108, firstImage);
  view.setUint32(112, 0);
  view.setUint32(116, 0);
  view.setUint32(128, 0x40);
  view.setUint32(192, fdst);
  view.setUint32(196, built ? built.flows.length : 0);
  view.setUint32(240, 0);
  view.setUint32(244, 0xffffffff);
  view.setUint32(248, frag);
  view.setUint32(252, skel);
  view.setUint32(260, 0xffffffff);
  record0.set(extended, 16 + headerLength);
  record0.set(name, 16 + headerLength + extended.length);

  return concat([
    palmDb(title, [record0, ...textRecords, ...pictures, ...tail]),
    new Uint8Array(padding),
  ]);
}

/** A PalmDB file named `title` holding `records`, each listed where it starts. */
function palmDb(title: string, records: readonly Uint8Array[]) {
  const listLength = 78 + records.length * 8 + 2;
  const header = new Uint8Array(listLength);
  const list = new DataView(header.buffer);
  header.set(ascii(title.slice(0, 31).replace(/[^\x20-\x7e]/g, "_")), 0);
  header.set(ascii("BOOKMOBI"), 60);
  list.setUint16(76, records.length);
  let offset = listLength;
  records.forEach((record, n) => {
    list.setUint32(78 + n * 8, offset);
    list.setUint32(78 + n * 8 + 4, n * 2);
    offset += record.length;
  });
  return concat([header, ...records]);
}

/** Where record `n` of a generated book starts, from its record list. */
export const recordStart = (book: Uint8Array, n: number) =>
  new DataView(book.buffer, book.byteOffset).getUint32(78 + n * 8);

/**
 * `book` with its records replaced by what `change` makes of copies of them, listed again, for
 * books damaged or hostile in ways `mobi` never writes.
 */
export function withRecords(
  book: Uint8Array,
  change: (records: Uint8Array[]) => Uint8Array[],
) {
  const count = new DataView(book.buffer, book.byteOffset).getUint16(76);
  const records = Array.from({ length: count }, (_, n) =>
    book.slice(
      recordStart(book, n),
      n + 1 < count ? recordStart(book, n + 1) : book.length,
    ),
  );
  return palmDb("Changed", change(records));
}
