const hex = (value: number, digits: number) =>
  value.toString(16).padStart(digits, "0");

/** Bytes shown as themselves in the text column: printable ASCII. Everything else is a dot. */
const printable = (byte: number) =>
  byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : ".";

/**
 * `bytes` as the lines of a hex dump, `width` bytes to a line: the offset, the bytes in hex
 * (a wider gap every eight), and the bytes as text. Short last lines are padded so the text
 * column stays aligned.
 */
function lines(bytes: Uint8Array, width: 8 | 16): string[] {
  const offsetDigits = Math.max(
    8,
    hex(Math.max(0, bytes.length - 1), 1).length,
  );
  const result: string[] = [];
  for (let start = 0; start < bytes.length; start += width) {
    const line = bytes.subarray(start, start + width);
    const cells: string[] = [];
    for (let index = 0; index < width; index++) {
      const byte = line[index];
      cells.push(byte === undefined ? "  " : hex(byte, 2));
      if (index % 8 === 7 && index < width - 1) cells.push("");
    }
    result.push(
      `${hex(start, offsetDigits)}  ${cells.join(" ")}  ${Array.from(line, printable).join("")}`,
    );
  }
  return result;
}

export const HexDump = { lines } as const;
