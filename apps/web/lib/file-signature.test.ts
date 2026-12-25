import { describe, expect, it } from "bun:test";
import { FileSignature } from "./file-signature";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string"
        ? Array.from(part, (char) => char.charCodeAt(0))
        : part,
    ),
  );

/** `size` zero bytes with `magic` written at `offset`. */
const placed = (size: number, offset: number, magic: number[]) => {
  const head = new Uint8Array(size);
  head.set(magic, offset);
  return head;
};

describe("FileSignature", () => {
  it("reads the format from the bytes, whatever the name says", () => {
    expect(FileSignature.identify(bytes("SQLite format 3\0"), "a.bin")).toEqual(
      { id: "sqlite", label: "SQLite database" },
    );
    expect(
      FileSignature.identify(bytes([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), "a.zip"),
    ).toEqual({ id: "wasm", label: "WebAssembly module" });
    expect(FileSignature.identify(bytes("RVZ", [1]), "Game.iso").label).toBe(
      "GameCube/Wii disc image (RVZ)",
    );
  });

  it("finds signatures past the start of a file", () => {
    const iso = placed(
      FileSignature.headBytes,
      32_769,
      [0x43, 0x44, 0x30, 0x30, 0x31],
    );
    expect(FileSignature.identify(iso, "disc.iso").id).toBe("iso9660");
    const tar = placed(512, 257, [0x75, 0x73, 0x74, 0x61, 0x72]);
    expect(FileSignature.identify(tar, "a").id).toBe("tar");
    const gamecube = placed(64, 0x1c, [0xc2, 0x33, 0x9f, 0x3d]);
    expect(FileSignature.identify(gamecube, "disc.iso").label).toBe(
      "GameCube disc image",
    );
  });

  it("lets the name tell apart formats sharing a container", () => {
    const zip = bytes([0x50, 0x4b, 0x03, 0x04]);
    expect(FileSignature.identify(zip, "Design.zip").label).toBe("ZIP archive");
    expect(FileSignature.identify(zip, "tool.jar").label).toBe(
      "Java archive (JAR)",
    );
    expect(FileSignature.identify(bytes("MZ"), "tool.exe").label).toBe(
      "Windows executable",
    );
    expect(FileSignature.identify(bytes("MZ"), "addon.node").label).toBe(
      "Node.js native module",
    );
  });

  it("names a DLL from its PE header", () => {
    const head = new Uint8Array(0x100);
    head.set([0x4d, 0x5a]);
    head.set([0x80], 0x3c);
    head.set([0x50, 0x45, 0, 0], 0x80);
    head.set([0x02, 0x20], 0x80 + 22);
    expect(FileSignature.identify(head, "renamed.exe").label).toBe(
      "Windows library (DLL)",
    );
  });

  it("tells a Java class from a universal Mach-O binary", () => {
    const magic = [0xca, 0xfe, 0xba, 0xbe];
    expect(
      FileSignature.identify(bytes(magic, [0, 0, 0, 61]), "Main.class").id,
    ).toBe("java-class");
    expect(FileSignature.identify(bytes(magic, [0, 0, 0, 2]), "tool").id).toBe(
      "mach-o",
    );
  });

  it("falls back to the name, then to plain binary data", () => {
    expect(FileSignature.identify(bytes([1, 2, 3]), "Budget.pack")).toEqual({
      id: "unknown",
      label: "Data pack",
    });
    expect(FileSignature.identify(new Uint8Array(), "blob").label).toBe(
      "Binary data",
    );
    expect(
      FileSignature.identify(bytes([1, 2, 3]), "a.constructor").label,
    ).toBe("Binary data");
  });
});
