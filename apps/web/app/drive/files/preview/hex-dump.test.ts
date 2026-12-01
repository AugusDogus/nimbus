import { describe, expect, it } from "bun:test";
import { HexDump } from "./hex-dump";

describe("HexDump", () => {
  it("shows offsets, bytes and printable text, aligned on a short last line", () => {
    const bytes = new TextEncoder().encode("SQLite format 3\0Budget");
    expect(HexDump.lines(bytes, 16)).toEqual([
      "00000000  53 51 4c 69 74 65 20 66  6f 72 6d 61 74 20 33 00  SQLite format 3.",
      "00000010  42 75 64 67 65 74                                 Budget",
    ]);
  });

  it("fits eight bytes to a line on narrow screens", () => {
    expect(HexDump.lines(new Uint8Array([0, 0x7f, 0x41]), 8)).toEqual([
      "00000000  00 7f 41                 ..A",
    ]);
  });

  it("shows nothing for no bytes", () => {
    expect(HexDump.lines(new Uint8Array(), 16)).toEqual([]);
  });
});
