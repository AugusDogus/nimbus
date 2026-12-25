import { CompoundFile } from "./compound-file";

/**
 * The text of a Word 97-2003 document (.doc, [MS-DOC]) as paragraphs, without formatting: the
 * main text, then footnotes, endnotes and text boxes, with fields shown by their results. Word 6
 * and 95 documents, which keep their text in one run, read too. Headers, footers and comments
 * are left out.
 */
export type LegacyWord =
  | { type: "ready"; paragraphs: string[] }
  | { type: "encrypted" }
  | { type: "damaged" };

/** wIdent: Word 97 and later, and Word 6 and 95. */
const word97Ident = 0xa5ec;
const word6Ident = 0xa5dc;
/** The first nFib of Word 97, whose FIB names a table stream and a piece table. */
const word97 = 0xc1;

class Damaged extends Error {}

function check(condition: boolean): asserts condition {
  if (!condition) throw new Damaged();
}

const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const cp1252 = new TextDecoder("windows-1252");
const utf16 = new TextDecoder("utf-16le");

/**
 * The characters in each of `ranges`, through the piece table in the table stream's CLX: each
 * piece is UTF-16, or "compressed" to one Windows-1252 byte per character. A piece can end
 * within a word, so only the ranges are kept apart, by a paragraph mark.
 */
function pieces(
  document: Uint8Array,
  table: Uint8Array,
  ranges: readonly (readonly [number, number])[],
) {
  const fib = viewOf(document);
  // FibBase, then FibRgW (csw words), FibRgLw (cslw longs), then FibRgFcLcb's pairs.
  const csw = fib.getUint16(32, true);
  const rgLw = 34 + csw * 2;
  const cslw = fib.getUint16(rgLw, true);
  const rgFcLcb = rgLw + 2 + cslw * 4 + 2;
  // fcClx and lcbClx are the 34th pair.
  const fcClx = fib.getUint32(rgFcLcb + 33 * 8, true);
  const lcbClx = fib.getUint32(rgFcLcb + 33 * 8 + 4, true);
  check(fcClx + lcbClx <= table.length);
  const clx = viewOf(table.subarray(fcClx, fcClx + lcbClx));
  let at = 0;
  // Prc entries of property changes come first; the Pcdt follows. Each one's length is signed
  // and the file's word, so it is checked to move forward within the CLX, or the loop could
  // run back over records forever.
  while (clx.getUint8(at) === 0x01) {
    const length = clx.getInt16(at + 1, true);
    check(length >= 0 && length <= 0x3fa2 && at + 3 + length < clx.byteLength);
    at += 3 + length;
  }
  check(clx.getUint8(at) === 0x02);
  const size = clx.getUint32(at + 1, true);
  const plc = viewOf(table.subarray(fcClx + at + 5, fcClx + at + 5 + size));
  check(plc.byteLength === size && size >= 4 && (size - 4) % 12 === 0);
  const pieceCount = (size - 4) / 12;
  const texts = ranges.map(([from, to]) => {
    const parts: string[] = [];
    for (let index = 0; index < pieceCount; index++) {
      const pieceStart = plc.getUint32(index * 4, true);
      const pieceEnd = plc.getUint32(index * 4 + 4, true);
      const start = Math.max(pieceStart, from);
      const end = Math.min(pieceEnd, to);
      if (end <= start) continue;
      const descriptor = (pieceCount + 1) * 4 + index * 8;
      const fc = plc.getUint32(descriptor + 2, true);
      const length = end - start;
      if (fc & 0x40000000) {
        const offset = (fc & 0x3fffffff) / 2 + (start - pieceStart);
        check(offset + length <= document.length);
        parts.push(cp1252.decode(document.subarray(offset, offset + length)));
      } else {
        const offset = fc + (start - pieceStart) * 2;
        check(offset + length * 2 <= document.length);
        parts.push(
          utf16.decode(document.subarray(offset, offset + length * 2)),
        );
      }
    }
    return parts.join("");
  });
  return texts.join("\r");
}

/**
 * Paragraphs from Word's text, its marks read as text: a paragraph or table cell ends with
 * \r or \x07, \v breaks a line, and a field shows its result rather than its code.
 */
function paragraphs(text: string) {
  const out: string[] = [];
  let current = "";
  // Each open field: whether its code part has ended and its result begun.
  const fields: boolean[] = [];
  // Open fields still in their code part, whose text is hidden.
  let inCode = 0;
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code === 0x13) {
      fields.push(false);
      inCode++;
      continue;
    }
    if (code === 0x14) {
      if (fields.at(-1) === false) {
        fields[fields.length - 1] = true;
        inCode--;
      }
      continue;
    }
    if (code === 0x15) {
      if (fields.pop() === false) inCode--;
      continue;
    }
    if (inCode > 0) continue;
    if (code === 0x0d || code === 0x07 || code === 0x0c) {
      out.push(current.trimEnd());
      current = "";
    } else if (code === 0x0b) current += "\n";
    else if (code === 0x09) current += "\t";
    else if (code === 0x1e) current += "-";
    else if (code === 0xa0) current += " ";
    // Other marks stand for pictures, notes, comments and hyphenation points.
    else if (code >= 0x20) current += char;
  }
  if (current.trim() !== "") out.push(current.trimEnd());
  // Empty paragraphs space a document out; the preview spaces its own.
  return out.filter((paragraph) => paragraph.trim() !== "");
}

function read(bytes: Uint8Array): LegacyWord {
  try {
    const file = CompoundFile.read(bytes, ["WordDocument", "0Table", "1Table"]);
    if (file.type !== "ready") return file;
    const document = file.streams.get("WordDocument");
    check(document !== undefined && document.length >= 32);
    const fib = viewOf(document);
    check([word97Ident, word6Ident].includes(fib.getUint16(0, true)));
    const flags = fib.getUint16(0x0a, true);
    if (flags & 0x0100) return { type: "encrypted" };
    const nFib = fib.getUint16(2, true);
    if (nFib < word97) {
      // Word 6 and 95: the text runs from fcMin to fcMac, one byte per character.
      const start = fib.getUint32(0x18, true);
      const end = fib.getUint32(0x1c, true);
      check(start <= end && end <= document.length);
      return {
        type: "ready",
        paragraphs: paragraphs(cp1252.decode(document.subarray(start, end))),
      };
    }
    const table = file.streams.get(flags & 0x0200 ? "1Table" : "0Table");
    check(table !== undefined);
    // The stories' lengths in characters, FibRgLw's longs from the fourth: main text,
    // footnotes, headers, an unused one, comments, endnotes, text boxes.
    const csw = fib.getUint16(32, true);
    const lengths = Array.from({ length: 7 }, (_, index) =>
      fib.getInt32(34 + csw * 2 + 2 + (3 + index) * 4, true),
    );
    check(lengths.every((length) => length >= 0));
    const [text = 0, notes = 0, headers = 0, unused = 0, comments = 0] =
      lengths;
    const [endnotes = 0, boxes = 0] = lengths.slice(5);
    const endnotesStart = text + notes + headers + unused + comments;
    return {
      type: "ready",
      paragraphs: paragraphs(
        pieces(document, table, [
          [0, text + notes],
          [endnotesStart, endnotesStart + endnotes + boxes],
        ]),
      ),
    };
  } catch (error) {
    if (error instanceof Damaged || error instanceof RangeError)
      return { type: "damaged" };
    throw error;
  }
}

export const LegacyWord = { read, paragraphs } as const;
