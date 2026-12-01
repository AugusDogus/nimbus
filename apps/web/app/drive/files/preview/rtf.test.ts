import { describe, expect, it } from "bun:test";
import { Rtf } from "./rtf";

const encode = (text: string) => new TextEncoder().encode(text);

describe("Rtf.read", () => {
  it("reads paragraphs, skipping tables of fonts and colours and hidden groups", () => {
    const result = Rtf.read(
      encode(
        "{\\rtf1\\ansi{\\fonttbl{\\f0 Calibri;}}{\\colortbl;\\red0\\green0\\blue0;}{\\*\\generator Writer;}{\\info{\\title Draft}}\\f0\\fs22 {\\b Quarterly budget review}\\par Spending stayed close to plan.\\line Travel ran over.\\par Caf\\'e9 \\u8364?5 and \\{braces\\}\\par}",
      ),
    );
    if (result.type !== "ready") throw new Error(result.type);
    expect(result.blocks).toEqual([
      { type: "paragraph", text: "Quarterly budget review" },
      {
        type: "paragraph",
        text: "Spending stayed close to plan.\nTravel ran over.",
      },
      { type: "paragraph", text: "Café €5 and {braces}" },
    ]);
  });

  it("keeps PNG and JPEG pictures and drops other picture formats", () => {
    const result = Rtf.read(
      encode(
        String.raw`{\rtf1 Before\par{\pict\pngblip\picw10\pich10 89504e47}{\pict\wmetafile8 0102}After\par}`,
      ),
    );
    if (result.type !== "ready") throw new Error(result.type);
    expect(result.blocks).toEqual([
      { type: "paragraph", text: "Before" },
      { type: "image", path: "picture-1" },
      { type: "paragraph", text: "After" },
    ]);
    expect(result.images["picture-1"]).toEqual({
      mime: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
  });

  it("refuses groups nested past the limit and calls other files damaged", () => {
    expect(Rtf.read(encode(`{\\rtf1${"{".repeat(300)}`))).toEqual({
      type: "too-large",
    });
    expect(Rtf.read(encode("plain text"))).toEqual({ type: "damaged" });
  });
});
