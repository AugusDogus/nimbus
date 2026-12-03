import { describe, expect, it } from "bun:test";
import { deflateSync } from "node:zlib";
import { MAX_NAME_TABLE, fontName } from "./font-name";

/** A name table with one record per [platform, language, name id, text]. */
function nameTable(records: Array<[number, number, number, string]>) {
  const encoded = records.map(([platform, , , text]) =>
    platform === 1
      ? new TextEncoder().encode(text)
      : Uint8Array.from([...text].flatMap((char) => [0, char.charCodeAt(0)])),
  );
  const strings = 6 + records.length * 12;
  const table = new Uint8Array(
    strings + encoded.reduce((sum, bytes) => sum + bytes.length, 0),
  );
  const view = new DataView(table.buffer);
  view.setUint16(2, records.length);
  view.setUint16(4, strings);
  let offset = 0;
  records.forEach(([platform, language, id], i) => {
    const record = 6 + i * 12;
    view.setUint16(record, platform);
    view.setUint16(record + 2, platform === 3 ? 1 : 0);
    view.setUint16(record + 4, language);
    view.setUint16(record + 6, id);
    view.setUint16(record + 8, encoded[i].length);
    view.setUint16(record + 10, offset);
    table.set(encoded[i], strings + offset);
    offset += encoded[i].length;
  });
  return table;
}

/** A TrueType font holding only `name`. */
function sfnt(name: Uint8Array) {
  const font = new Uint8Array(28 + name.length);
  const view = new DataView(font.buffer);
  view.setUint32(0, 0x10000);
  view.setUint16(4, 1);
  font.set(new TextEncoder().encode("name"), 12);
  view.setUint32(20, 28);
  view.setUint32(24, name.length);
  font.set(name, 28);
  return font;
}

/** A WOFF font holding only `name`, compressed, its uncompressed length `declared`. */
function woff(name: Uint8Array, declared = name.length) {
  const compressed = deflateSync(name);
  const font = new Uint8Array(64 + compressed.length);
  const view = new DataView(font.buffer);
  font.set(new TextEncoder().encode("wOFF"), 0);
  view.setUint16(12, 1);
  font.set(new TextEncoder().encode("name"), 44);
  view.setUint32(48, 64);
  view.setUint32(52, compressed.length);
  view.setUint32(56, declared);
  font.set(compressed, 64);
  return font;
}

const names = nameTable([
  [1, 0, 1, "Mac Family"],
  [3, 0x409, 1, "Sample Sans"],
  [3, 0x407, 4, "Sample Sans Fett"],
  [3, 0x409, 4, "Sample Sans Bold"],
]);

describe("fontName", () => {
  it("reads the full name, preferring Windows US English", async () => {
    expect(await fontName(sfnt(names))).toBe("Sample Sans Bold");
  });

  it("reads the name from a compressed WOFF table", async () => {
    expect(await fontName(woff(names))).toBe("Sample Sans Bold");
  });

  it("falls back to the family, and to Mac names", async () => {
    expect(
      await fontName(sfnt(nameTable([[3, 0x409, 1, "Sample Sans"]]))),
    ).toBe("Sample Sans");
    expect(await fontName(sfnt(nameTable([[1, 0, 4, "Mac Sans"]])))).toBe(
      "Mac Sans",
    );
  });

  it("gives no name for fonts it cannot read", async () => {
    expect(await fontName(new TextEncoder().encode("wOF2 compressed"))).toBe(
      null,
    );
    expect(await fontName(sfnt(names).subarray(0, 40))).toBe(null);
    expect(await fontName(new Uint8Array(3))).toBe(null);
  });

  it("gives no name when a WOFF name table inflates to other than its declared length", async () => {
    expect(await fontName(woff(names, names.length - 1))).toBe(null);
    expect(await fontName(woff(names, names.length + 1))).toBe(null);
  });

  it("never inflates a WOFF name table past its declared length or the limit", async () => {
    // Zeros compress a thousandfold: 256 MiB fits in a quarter of a megabyte.
    const bomb = new Uint8Array(256 * 1024 * 1024);
    const before = process.memoryUsage().rss;
    const started = performance.now();
    expect(await fontName(woff(bomb, 1024))).toBe(null);
    expect(await fontName(woff(bomb, MAX_NAME_TABLE + 1))).toBe(null);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 * 1024);
  });
});
