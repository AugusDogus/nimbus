import { expect, test } from "bun:test";
import { zlibSync } from "fflate";
import { Inflate } from "./inflate";

test("inflates zlib data whole within its limit", async () => {
  const text = new TextEncoder().encode("A font's bytes. ".repeat(1000));
  expect(await Inflate.zlib(zlibSync(text), text.length)).toEqual(text);
});

test("stops a stream that inflates past its limit a few megabytes after it", async () => {
  const bomb = zlibSync(new Uint8Array(64 * 1024 * 1024));
  const inflated = await Inflate.zlib(bomb, 1024 * 1024);
  expect(inflated.length).toBeGreaterThan(1024 * 1024);
  expect(inflated.length).toBeLessThan(8 * 1024 * 1024);
});

test("rejects data that is not zlib", async () => {
  await expect(
    Inflate.zlib(new Uint8Array(64).fill(7), 1024),
  ).rejects.toThrow();
});
