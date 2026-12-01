import { describe, expect, it } from "bun:test";
import { binaryPlistToXml, isBinaryPlist } from "./binary-plist";

const hex = (text: string) =>
  new Uint8Array(text.match(/../g)?.map((pair) => parseInt(pair, 16)) ?? []);

// A made-up property list with every common type, written as a binary property list.
const sample = hex(
  "62706c6973743030db0102030405060708090a0b0c0d0e0f1011141516171a5342696754426c6f6255436f756e7455456d707479544e616d65564e6573746564534f6666524f6e55526174696f5454616773545768656e13fffffffffffffffb44000168691003a056427564676574d11213534b65795556616c75650809233ff8000000000000a2181953613c626600630061006600e9002027133341c852d844000000081f23282e34394044474d5257606567686f72767c7d7e878a8e9b0000000000000101000000000000001b000000000000000000000000000000a4",
);

describe("binaryPlistToXml", () => {
  it("writes a binary property list as the XML property list it stands for", () => {
    expect(isBinaryPlist(sample)).toBe(true);
    expect(binaryPlistToXml(sample)).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0">',
        "<dict>",
        "\t<key>Big</key>",
        "\t<integer>-5</integer>",
        "\t<key>Blob</key>",
        "\t<data>AAFoaQ==</data>",
        "\t<key>Count</key>",
        "\t<integer>3</integer>",
        "\t<key>Empty</key>",
        "\t<array/>",
        "\t<key>Name</key>",
        "\t<string>Budget</string>",
        "\t<key>Nested</key>",
        "\t<dict>",
        "\t\t<key>Key</key>",
        "\t\t<string>Value</string>",
        "\t</dict>",
        "\t<key>Off</key>",
        "\t<false/>",
        "\t<key>On</key>",
        "\t<true/>",
        "\t<key>Ratio</key>",
        "\t<real>1.5</real>",
        "\t<key>Tags</key>",
        "\t<array>",
        "\t\t<string>a&lt;b</string>",
        "\t\t<string>café ✓</string>",
        "\t</array>",
        "\t<key>When</key>",
        "\t<date>2026-11-12T08:30:00Z</date>",
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    );
  });

  it("refuses bytes that are not a whole binary property list", () => {
    expect(binaryPlistToXml(sample.subarray(0, 120))).toBeNull();
    expect(binaryPlistToXml(new TextEncoder().encode("<plist/>"))).toBeNull();
    // An array that contains itself.
    const loop = hex(
      "62706c6973743030a100" +
        "08" +
        "000000000000010100000000000000010000000000000000000000000000000a",
    );
    expect(binaryPlistToXml(loop)).toBeNull();
  });
});
