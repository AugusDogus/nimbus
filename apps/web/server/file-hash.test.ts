import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { openTestDrive, type TestDrive } from "./drive-testing";
import { FileHash } from "./file-hash";

let drive: TestDrive;
beforeEach(async () => {
  drive = await openTestDrive();
});
afterEach(async () => {
  await drive.close();
});

const sha256 = (content: string) =>
  createHash("sha256").update(content).digest("hex");

test("hashes a file streamed from disk, again for each version", async () => {
  const content = "x".repeat(3 * 1024 * 1024 + 17);
  await drive.write("disk.img", content);
  const signal = new AbortController().signal;
  expect(
    await FileHash.of("disk.img", drive.absolute("disk.img"), signal),
  ).toEqual({ kind: "ready", sha256: sha256(content) });
  await drive.write("disk.img", "changed");
  expect(
    await FileHash.of("disk.img", drive.absolute("disk.img"), signal),
  ).toEqual({ kind: "ready", sha256: sha256("changed") });
});

test("stops when whoever asked leaves", async () => {
  await drive.write("big.img", "y".repeat(1024));
  const controller = new AbortController();
  controller.abort();
  await expect(
    FileHash.of("big.img", drive.absolute("big.img"), controller.signal),
  ).rejects.toThrow();
});
