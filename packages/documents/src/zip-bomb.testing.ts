import { strToU8, zipSync } from "fflate";

/**
 * Tests only: a small ZIP whose one entry, `name`, claims to unpack to `claimed` bytes, as a
 * decompression bomb's entries do, without a test having to make or compress that much.
 */
export function zipBomb(name: string, claimed: number) {
  const zip = zipSync({ [name]: strToU8("<x/>".repeat(64)) }, { level: 6 });
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let at = 0; at + 4 <= zip.byteLength; at++) {
    const signature = view.getUint32(at, true);
    // Uncompressed size: in the local header, and in the central directory's record.
    if (signature === 0x04034b50) view.setUint32(at + 22, claimed, true);
    if (signature === 0x02014b50) view.setUint32(at + 24, claimed, true);
  }
  return zip;
}
