/** Whether bytes start as a binary property list does. */
export const isBinaryPlist = (bytes: Uint8Array) =>
  bytes.length >= 8 &&
  new TextDecoder().decode(bytes.subarray(0, 8)) === "bplist00";

/** Nesting deeper than this is not shown: real property lists stay far shallower. */
const MAX_DEPTH = 64;
/** Shared objects can make the text far longer than the file; it stops growing here. */
const MAX_LENGTH = 4 * 1024 * 1024;

const escape = (text: string) =>
  text.replace(/[&<>]/g, (char) =>
    char === "&" ? "&amp;" : char === "<" ? "&lt;" : "&gt;",
  );

const base64 = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** Seconds since 2001-01-01, the epoch property list dates count from. */
const EPOCH = Date.UTC(2001, 0, 1);

class Malformed extends Error {}

/**
 * A binary property list (bplist00) as the XML property list it stands for, so it reads as
 * text. Null when the bytes are not a whole, well-formed binary property list, such as one cut
 * off where the preview stopped loading.
 */
export function binaryPlistToXml(bytes: Uint8Array): string | null {
  try {
    return decode(bytes);
  } catch (error) {
    if (error instanceof Malformed || error instanceof RangeError) return null;
    throw error;
  }
}

function decode(bytes: Uint8Array) {
  if (!isBinaryPlist(bytes) || bytes.length < 40) throw new Malformed();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const trailer = bytes.length - 32;
  const offsetSize = view.getUint8(trailer + 6);
  const refSize = view.getUint8(trailer + 7);
  const count = safe(view.getBigUint64(trailer + 8));
  const top = safe(view.getBigUint64(trailer + 16));
  const table = safe(view.getBigUint64(trailer + 24));
  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 8 ||
    top >= count ||
    table + count * offsetSize > trailer
  )
    throw new Malformed();

  const uint = (at: number, size: number) => {
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + view.getUint8(at + i);
    return value;
  };
  const offsetOf = (ref: number) => {
    if (ref >= count) throw new Malformed();
    const offset = uint(table + ref * offsetSize, offsetSize);
    if (offset < 8 || offset >= table) throw new Malformed();
    return offset;
  };
  /** An object's length and where its content starts, from its marker's low nibble. */
  const lengthAt = (at: number) => {
    const info = view.getUint8(at) & 0x0f;
    if (info !== 0x0f) return { length: info, start: at + 1 };
    const marker = view.getUint8(at + 1);
    if (marker >> 4 !== 0x1) throw new Malformed();
    const size = 1 << (marker & 0x0f);
    return { length: uint(at + 2, size), start: at + 2 + size };
  };

  /** The string object at `at`, ASCII or UTF-16, or null for another kind of object. */
  const stringAt = (at: number) => {
    const kind = view.getUint8(at) >> 4;
    if (kind !== 0x5 && kind !== 0x6) return null;
    const { length: size, start } = lengthAt(at);
    return kind === 0x5
      ? new TextDecoder("latin1").decode(
          bytes.subarray(start, end(start, size)),
        )
      : new TextDecoder("utf-16be").decode(
          bytes.subarray(start, end(start, size * 2)),
        );
  };

  const out: string[] = [];
  let written = 0;
  const emit = (indent: number, line: string) => {
    written += indent + line.length + 1;
    if (written > MAX_LENGTH) throw new Malformed();
    out.push("\t".repeat(indent) + line);
  };
  const path = new Set<number>();

  const write = (ref: number, indent: number) => {
    if (indent > MAX_DEPTH || path.has(ref)) throw new Malformed();
    const at = offsetOf(ref);
    const marker = view.getUint8(at);
    const kind = marker >> 4;
    const info = marker & 0x0f;
    switch (kind) {
      case 0x0:
        if (info === 0x8) return emit(indent, "<false/>");
        if (info === 0x9) return emit(indent, "<true/>");
        throw new Malformed();
      case 0x1: {
        const size = 1 << info;
        if (size > 8) throw new Malformed();
        // Eight-byte integers are signed; shorter ones are not.
        const value =
          size === 8
            ? view.getBigInt64(at + 1).toString()
            : String(uint(at + 1, size));
        return emit(indent, `<integer>${value}</integer>`);
      }
      case 0x2: {
        const value =
          info === 2
            ? view.getFloat32(at + 1)
            : info === 3
              ? view.getFloat64(at + 1)
              : null;
        if (value === null) throw new Malformed();
        return emit(indent, `<real>${value}</real>`);
      }
      case 0x3: {
        if (info !== 3) throw new Malformed();
        const date = new Date(EPOCH + view.getFloat64(at + 1) * 1000);
        if (Number.isNaN(date.getTime())) throw new Malformed();
        return emit(
          indent,
          `<date>${date.toISOString().replace(/\.\d+Z$/, "Z")}</date>`,
        );
      }
      case 0x4: {
        const { length: size, start } = lengthAt(at);
        return emit(
          indent,
          `<data>${base64(bytes.subarray(start, end(start, size)))}</data>`,
        );
      }
      case 0x5:
      case 0x6:
        return emit(indent, `<string>${escape(stringAt(at) ?? "")}</string>`);
      case 0x8:
        emit(indent, "<dict>");
        emit(indent + 1, "<key>CF$UID</key>");
        emit(indent + 1, `<integer>${uint(at + 1, info + 1)}</integer>`);
        return emit(indent, "</dict>");
      case 0xa:
      case 0xc: {
        const { length: size, start } = lengthAt(at);
        end(start, size * refSize);
        if (size === 0) return emit(indent, "<array/>");
        path.add(ref);
        emit(indent, "<array>");
        for (let i = 0; i < size; i++)
          write(uint(start + i * refSize, refSize), indent + 1);
        emit(indent, "</array>");
        path.delete(ref);
        return;
      }
      case 0xd: {
        const { length: size, start } = lengthAt(at);
        end(start, size * 2 * refSize);
        if (size === 0) return emit(indent, "<dict/>");
        path.add(ref);
        emit(indent, "<dict>");
        for (let i = 0; i < size; i++) {
          const key = stringAt(offsetOf(uint(start + i * refSize, refSize)));
          if (key === null) throw new Malformed();
          emit(indent + 1, `<key>${escape(key)}</key>`);
          write(uint(start + (size + i) * refSize, refSize), indent + 1);
        }
        emit(indent, "</dict>");
        path.delete(ref);
        return;
      }
      default:
        throw new Malformed();
    }
  };

  /** The end of `size` bytes from `start`, which must lie before the offset table. */
  function end(start: number, size: number) {
    if (start + size > table) throw new Malformed();
    return start + size;
  }

  write(top, 0);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    ...out,
    "</plist>",
    "",
  ].join("\n");
}

function safe(value: bigint) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Malformed();
  return Number(value);
}
