import { describe, expect, it } from "bun:test";
import { decodeCp437 } from "./cp437";

describe("decodeCp437", () => {
  it("draws box art and accents from DOS bytes, keeping ASCII", () => {
    // ╔═╗ / ║A║ / ╚═╝ and "café" as a DOS editor saved them.
    const bytes = new Uint8Array([
      0xc9, 0xcd, 0xbb, 0x0a, 0xba, 0x41, 0xba, 0x0a, 0xc8, 0xcd, 0xbc, 0x0a,
      0x63, 0x61, 0x66, 0x82, 0xb0, 0xb1, 0xb2, 0xdb,
    ]);
    expect(decodeCp437(bytes)).toBe("╔═╗\n║A║\n╚═╝\ncafé░▒▓█");
  });
});
