import { describe, expect, it } from "bun:test";
import { doc as word97 } from "@/e2e/office-files";
import { LegacyWord } from "./legacy-word";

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
