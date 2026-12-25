import { describe, expect, it } from "bun:test";
import { doc as word97 } from "@/e2e/office-files";
import { LegacyWord } from "@nimbus/documents/legacy-word";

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

  it("joins text stored in several pieces, keeping endnotes apart from the main text", () => {
    expect(
      LegacyWord.read(
        word97("Hello wo", {
          rest: [
            { text: "rld ☕\rLast", compressed: false },
            { text: " line", compressed: true },
            { text: "End", compressed: true },
            { text: "note\r", compressed: false },
          ],
          endnotes: "Endnote\r".length,
        }),
      ),
    ).toEqual({
      type: "ready",
      paragraphs: ["Hello world ☕", "Last line", "Endnote"],
    });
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

  it("reads past property change records, and calls one that does not move forward damaged", () => {
    // A Prc: clxt 0x01, then cbGrpprl, a signed 16-bit length, then that many bytes.
    const prc = (length: number, body = 0) => {
      const bytes = new Uint8Array(3 + body);
      bytes[0] = 0x01;
      new DataView(bytes.buffer).setInt16(1, length, true);
      return bytes;
    };
    expect(LegacyWord.read(word97("Budget\r", { prc: prc(2, 2) }))).toEqual({
      type: "ready",
      paragraphs: ["Budget"],
    });
    // A length of -3 points back at the same record, and -6 at the one before it.
    for (const length of [-3, -6, -1, 0x3fa3])
      expect(
        LegacyWord.read(
          word97("Budget\r", {
            prc: new Uint8Array([...prc(0), ...prc(length)]),
          }),
        ),
      ).toEqual({ type: "damaged" });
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
