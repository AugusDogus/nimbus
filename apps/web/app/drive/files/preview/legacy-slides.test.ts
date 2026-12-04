import { describe, expect, it } from "bun:test";
import { ppt as presentation } from "@/e2e/office-files";
import { LegacySlides } from "@nimbus/documents/legacy-slides";

describe("LegacySlides.read", () => {
  it("reads each slide's title, body and text boxes", () => {
    expect(LegacySlides.read(presentation())).toEqual({
      type: "ready",
      slides: [
        { title: "Budget", paragraphs: ["Notes", "for Sam", "Box text"] },
      ],
    });
  });

  it("reads all text but the masters' when its edits cannot be followed", () => {
    expect(LegacySlides.read(presentation({ currentUser: false }))).toEqual({
      type: "ready",
      slides: [
        { title: null, paragraphs: ["Budget", "Notes", "for Sam", "Box text"] },
      ],
    });
  });

  it("says an encrypted presentation is encrypted, and a broken one damaged", () => {
    expect(LegacySlides.read(presentation({ encrypted: true }))).toEqual({
      type: "encrypted",
    });
    expect(LegacySlides.read(new Uint8Array(1000))).toEqual({
      type: "damaged",
    });
  });
});
