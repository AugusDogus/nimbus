import { describe, expect, it } from "bun:test";
import { compoundFile } from "./compound-file.testing";
import { LegacyWord } from "./legacy-word";

/**
 * A Word 97 document whose main text is `text`, in one piece: one byte per character when
 * `compressed`, else UTF-16. Its FIB has the usual 14 words, 22 longs and 93 pairs.
 */
function word97(text: string, { compressed = true, encrypted = false } = {}) {
  const fibSize = 32 + 2 + 14 * 2 + 2 + 22 * 4 + 2 + 93 * 8;
  const textAt = 1024;
  const encoded = compressed
    ? Uint8Array.from(text, (char) => char.charCodeAt(0))
    : new Uint8Array(Buffer.from(text, "utf16le"));
  const document = new Uint8Array(Math.max(4096, textAt + encoded.length));
  const fib = new DataView(document.buffer);
  fib.setUint16(0, 0xa5ec, true);
  fib.setUint16(2, 0xc1, true);
  fib.setUint16(0x0a, 0x0200 | (encrypted ? 0x0100 : 0), true);
  fib.setUint16(32, 14, true);
  const rgLw = 34 + 14 * 2;
  fib.setUint16(rgLw, 22, true);
  fib.setInt32(rgLw + 2 + 3 * 4, text.length, true);
  const rgFcLcb = rgLw + 2 + 22 * 4;
  fib.setUint16(rgFcLcb, 93, true);
  document.set(encoded, textAt);
  expect(fibSize).toBeLessThan(textAt);

  // The table stream: a CLX of one Pcdt, whose PlcPcd holds one piece.
  const table = new Uint8Array(64);
  const clx = new DataView(table.buffer);
  clx.setUint8(0, 0x02);
  clx.setUint32(1, 4 * 2 + 8, true);
  clx.setUint32(5, 0, true);
  clx.setUint32(9, text.length, true);
  clx.setUint32(13 + 2, compressed ? (textAt * 2) | 0x40000000 : textAt, true);
  fib.setUint32(rgFcLcb + 2 + 33 * 8, 0, true);
  fib.setUint32(rgFcLcb + 2 + 33 * 8 + 4, 5 + 16, true);
  return compoundFile({ WordDocument: document, "1Table": table });
}

describe("LegacyWord.read", () => {
  it("reads paragraphs of one-byte and UTF-16 text", () => {
    expect(LegacyWord.read(word97("Budget\rNotes for Sam\r"))).toEqual({
      type: "ready",
      paragraphs: ["Budget", "Notes for Sam"],
    });
    expect(LegacyWord.read(word97("Café ☕\r", { compressed: false }))).toEqual(
      { type: "ready", paragraphs: ["Café ☕"] },
    );
  });

  it("says an encrypted document is encrypted, and a broken one damaged", () => {
    expect(LegacyWord.read(word97("Hidden\r", { encrypted: true }))).toEqual({
      type: "encrypted",
    });
    expect(LegacyWord.read(new Uint8Array(1000))).toEqual({ type: "damaged" });
    const cut = word97("Budget\r");
    expect(LegacyWord.read(cut.subarray(0, 1024))).toEqual({
      type: "damaged",
    });
  });
});

describe("LegacyWord.paragraphs", () => {
  it("shows fields by their results and table cells as paragraphs", () => {
    expect(
      LegacyWord.paragraphs(
        "Page \x13 PAGE \x141\x15 of 2\rName\x07Alex\x07\x07Line\vbreak\r\r",
      ),
    ).toEqual(["Page 1 of 2", "Name", "Alex", "Line\nbreak"]);
  });

  it("hides the code of nested fields and of fields with no result", () => {
    expect(
      LegacyWord.paragraphs(
        "\x13 IF \x13 PAGE \x141\x15 \x14yes\x15 and \x13 TOC \x15done\r",
      ),
    ).toEqual(["yes and done"]);
  });
});
