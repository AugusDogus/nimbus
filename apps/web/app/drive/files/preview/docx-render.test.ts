import { describe, expect, it } from "bun:test";
import { DocxRender } from "./docx-render";

/** A stand-in for docx-preview's document: rIdOther names one picture, every other id another. */
class FakeDocument {
  documentPart = { path: "word/document.xml" };
  reads: string[] = [];
  getPathById(_part: unknown, id: string) {
    return id === "rIdOther" ? "word/media/other.png" : "word/media/logo.png";
  }
  async loadDocumentImage(id: string) {
    this.reads.push(id);
    return `data:image/png;base64,${id}`;
  }
}

describe("DocxRender.shareImages", () => {
  it("reads each picture once, however many times it is referenced", async () => {
    const document = new FakeDocument();
    DocxRender.shareImages(document);
    const urls = await Promise.all([
      document.loadDocumentImage("rIdLogo"),
      document.loadDocumentImage("rIdLogo"),
      document.loadDocumentImage("rIdLogo2"),
      document.loadDocumentImage("rIdOther"),
    ]);
    expect(document.reads).toEqual(["rIdLogo", "rIdOther"]);
    expect(urls).toEqual([
      "data:image/png;base64,rIdLogo",
      "data:image/png;base64,rIdLogo",
      "data:image/png;base64,rIdLogo",
      "data:image/png;base64,rIdOther",
    ]);
  });

  it("leaves a document without those methods alone", () => {
    const other = { load: () => null };
    DocxRender.shareImages(other);
    expect(Object.keys(other)).toEqual(["load"]);
  });
});
