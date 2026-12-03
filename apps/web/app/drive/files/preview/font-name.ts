/** Name table ids: the full name ("Sans Bold"), and the family ("Sans") when that is missing. */
const FULL_NAME = 4;
const FAMILY = 1;

/**
 * The largest name table read. Its records' offsets and lengths are 16-bit, so no real table
 * comes near this.
 */
export const MAX_NAME_TABLE = 1024 * 1024;

/**
 * `table` inflated from zlib, or null unless it is exactly `length` bytes: inflating stops as
 * soon as it passes that length, so a small table cannot unpack into a large one.
 */
async function inflate(table: Uint8Array, length: number) {
  // A compressed WOFF table is zlib data, which "deflate" reads.
  const reader = new Blob([table.slice()])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const out = new Uint8Array(length);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > length) {
        await reader.cancel();
        return null;
      }
      out.set(value, offset);
      offset += value.byteLength;
    }
  } catch {
    // Data that is not zlib, in a damaged font.
    return null;
  }
  return offset === length ? out : null;
}

const tag = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

/** The bytes of the font's name table, decompressed from WOFF where needed, or null. */
async function nameTable(bytes: Uint8Array): Promise<Uint8Array | null> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = tag(bytes, 0);
  if (signature === "wOFF") {
    const count = view.getUint16(12);
    for (let i = 0; i < count; i++) {
      const entry = 44 + i * 20;
      if (tag(bytes, entry) !== "name") continue;
      const offset = view.getUint32(entry + 4);
      const compressed = view.getUint32(entry + 8);
      const original = view.getUint32(entry + 12);
      const table = bytes.subarray(offset, offset + compressed);
      if (table.length !== compressed || original > MAX_NAME_TABLE) return null;
      if (compressed === original) return table;
      return inflate(table, original);
    }
    return null;
  }
  if (
    signature !== "OTTO" &&
    signature !== "true" &&
    view.getUint32(0) !== 0x10000
  )
    return null;
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) {
    const record = 12 + i * 16;
    if (tag(bytes, record) !== "name") continue;
    const offset = view.getUint32(record + 8);
    const length = view.getUint32(record + 12);
    const table = bytes.subarray(offset, offset + length);
    return table.length === length ? table : null;
  }
  return null;
}

/** Decoders for name records: Unicode and Windows names are UTF-16; Mac names are Mac Roman. */
const decoderFor = (platform: number) =>
  platform === 0 || platform === 3
    ? new TextDecoder("utf-16be")
    : platform === 1
      ? new TextDecoder("macintosh")
      : null;

/** Which record to prefer: Windows US English, then other Windows, Unicode and Mac names. */
const rank = (platform: number, language: number) =>
  platform === 3 ? (language === 0x409 ? 0 : 1) : platform === 0 ? 2 : 3;

/**
 * A font's own name, such as "Sans Bold", read from its name table, or null when the file is
 * not a TrueType, OpenType or WOFF font Nimbus can read the name of (WOFF2 compresses the
 * table with Brotli, which browsers cannot decompress for a page).
 */
export async function fontName(bytes: Uint8Array): Promise<string | null> {
  try {
    const table = await nameTable(bytes);
    if (!table) return null;
    const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
    const count = view.getUint16(2);
    const strings = view.getUint16(4);
    let best: { score: number; name: string } | null = null;
    for (let i = 0; i < count; i++) {
      const record = 6 + i * 12;
      const platform = view.getUint16(record);
      const language = view.getUint16(record + 4);
      const id = view.getUint16(record + 6);
      if (id !== FULL_NAME && id !== FAMILY) continue;
      const decoder = decoderFor(platform);
      if (!decoder) continue;
      // The full name outranks the family whatever the platform.
      const score = (id === FULL_NAME ? 0 : 10) + rank(platform, language);
      if (best && best.score <= score) continue;
      const start = strings + view.getUint16(record + 10);
      const slice = table.subarray(start, start + view.getUint16(record + 8));
      const name = decoder.decode(slice).trim();
      if (name) best = { score, name };
    }
    return best?.name ?? null;
  } catch (error) {
    // Offsets that point past the end of a damaged font.
    if (error instanceof RangeError) return null;
    throw error;
  }
}
