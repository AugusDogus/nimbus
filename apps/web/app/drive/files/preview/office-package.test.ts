import { describe, expect, it } from "bun:test";
import { strFromU8, strToU8, zipSync } from "fflate";
import { OfficePackage } from "./office-package";

describe("OfficePackage", () => {
  it("unpacks the package's files, without its folders", () => {
    const text = "<w:document/>".repeat(1000);
    const result = OfficePackage.read(
      zipSync({ word: { "document.xml": strToU8(text) }, "word/media/": {} }),
    );
    if (result.type !== "ready") throw new Error(`got ${result.type}`);
    expect(Object.keys(result.files)).toEqual(["word/document.xml"]);
    expect(
      strFromU8(result.files["word/document.xml"] ?? new Uint8Array()),
    ).toBe(text);
  });

  it("refuses a package that unpacks to more than the limit", () => {
    const original = zipSync({ "word/document.xml": new Uint8Array(2048) });
    expect(
      OfficePackage.read(original, { entries: 10, unpackedBytes: 1024 }),
    ).toEqual({ type: "too-large" });
  });

  it("refuses a package with too many entries", () => {
    const files = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [`f${index}`, strToU8("x")]),
    );
    expect(
      OfficePackage.read(zipSync(files), { entries: 10, unpackedBytes: 1024 }),
    ).toEqual({ type: "too-large" });
  });

  it("unpacks no more than an entry claims, when it claims less than it holds", () => {
    const original = zipSync({ "word/document.xml": new Uint8Array(4 << 20) });
    // The central directory's uncompressed size, rewritten to claim one kilobyte.
    const view = new DataView(original.buffer);
    let central = original.byteLength - 22;
    while (view.getUint32(central, true) !== 0x02014b50) central--;
    view.setUint32(central + 24, 1024, true);
    const result = OfficePackage.read(original, {
      entries: 10,
      unpackedBytes: 64 * 1024,
    });
    if (result.type === "ready")
      expect(result.files["word/document.xml"]?.byteLength).toBeLessThanOrEqual(
        1024,
      );
    else expect(result.type).toBe("damaged");
  });

  it("calls anything that is not a ZIP package damaged", () => {
    expect(OfficePackage.read(strToU8("not a zip"))).toEqual({
      type: "damaged",
    });
  });
});
