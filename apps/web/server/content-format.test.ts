import { describe, expect, it } from "bun:test";
import { ContentFormat } from "./content-format";

describe("ContentFormat.of", () => {
  it("reads each kind of file with words the way its format needs", () => {
    expect(ContentFormat.of("Report.PDF")).toEqual({ reader: "pdf" });
    expect(ContentFormat.of("Plan.docx")).toEqual({
      reader: "document",
      format: "docx",
    });
    expect(ContentFormat.of("Slides.ppt")).toEqual({
      reader: "document",
      format: "ppt",
    });
    expect(ContentFormat.of("Budget.xlsx")).toEqual({
      reader: "sheet",
      format: "xlsx",
    });
    expect(ContentFormat.of("notes.md")).toEqual({
      reader: "text",
      format: "plain",
    });
    expect(ContentFormat.of("main.ts")).toEqual({
      reader: "text",
      format: "plain",
    });
    expect(ContentFormat.of("Film.en.srt")).toEqual({
      reader: "text",
      format: "subtitles",
    });
    expect(ContentFormat.of("Film.ass")).toEqual({
      reader: "text",
      format: "subtitles",
    });
    expect(ContentFormat.of("README")).toEqual({ reader: "sniff" });
  });

  it("skips files with no words to index", () => {
    for (const name of ["Photo.jpg", "Film.mkv", "Song.mp3", "Backup.zip"])
      expect(ContentFormat.of(name)).toBeNull();
  });
});
