import { describe, expect, it } from "bun:test";
import { strToU8 } from "fflate";
import { OfficeZip } from "./office-zip";

describe("OfficeZip", () => {
  it("reads unpacked files as JSZip would hand them to docx-preview", async () => {
    const zip = await OfficeZip.loadAsync({
      "word/document.xml": strToU8("﻿<w:document/>"),
      "word/media/a.png": new Uint8Array([1, 2, 3]),
    });
    expect(await zip.files["word/document.xml"]?.async("string")).toBe(
      "<w:document/>",
    );
    expect(await zip.files["word/media/a.png"]?.async("uint8array")).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    const blob = await zip.files["word/media/a.png"]?.async("blob");
    expect(blob instanceof Blob ? blob.size : null).toBe(3);
    expect(zip.files["word/missing.xml"]).toBeUndefined();
  });

  it("refuses anything but unpacked files, such as a ZIP's own bytes", () => {
    expect(OfficeZip.loadAsync(new Uint8Array([0x50, 0x4b]))).rejects.toThrow();
  });
});
