import { describe, expect, it } from "bun:test";
import { CompoundFile } from "./compound-file";
import { compoundFile } from "./compound-file.testing";

describe("CompoundFile.read", () => {
  it("reads the named streams, small ones from the mini stream", () => {
    const small = new TextEncoder().encode("Budget notes");
    const large = new Uint8Array(10_000).map((_, index) => index % 251);
    const file = compoundFile({ Small: small, Large: large, Other: small });
    const read = CompoundFile.read(file, ["Small", "Large"]);
    if (read.type !== "ready") throw new Error("not read");
    expect(read.streams.get("Small")).toEqual(small);
    expect(read.streams.get("Large")).toEqual(large);
    // Streams not asked for are not read.
    expect(read.streams.has("Other")).toBe(false);
  });

  it("reads a file that is not a compound file, or is cut short, as damaged", () => {
    expect(CompoundFile.read(new Uint8Array(600), ["A"])).toEqual({
      type: "damaged",
    });
    const file = compoundFile({ Large: new Uint8Array(10_000) });
    expect(CompoundFile.read(file.subarray(0, 2048), ["Large"])).toEqual({
      type: "damaged",
    });
  });

  it("reads a sector chain that loops as damaged instead of following it", () => {
    const file = compoundFile({ Large: new Uint8Array(10_000) });
    const view = new DataView(file.buffer);
    // The FAT is sector 0; point the large stream's first sector at itself.
    const start = new DataView(file.buffer, 512 * 2).getUint32(
      128 + 0x74,
      true,
    );
    view.setUint32(512 + start * 4, start, true);
    expect(CompoundFile.read(file, ["Large"])).toEqual({ type: "damaged" });
  });
});
