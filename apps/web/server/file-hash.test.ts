import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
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

test("hashes on a thread of its own, never on the server's", async () => {
  const content = "z".repeat(2 * 1024 * 1024);
  await drive.write("thread.img", content);
  const update = spyOn(Bun.CryptoHasher.prototype, "update");
  try {
    expect(
      await FileHash.of(
        "thread.img",
        drive.absolute("thread.img"),
        new AbortController().signal,
      ),
    ).toEqual({ kind: "ready", sha256: sha256(content) });
    expect(update).not.toHaveBeenCalled();
  } finally {
    update.mockRestore();
  }
});

test("stops partway when whoever asked leaves, then hashes the next file", async () => {
  await drive.write("large.img", "w".repeat(64 * 1024 * 1024));
  const controller = new AbortController();
  const hashing = FileHash.of(
    "large.img",
    drive.absolute("large.img"),
    controller.signal,
  );
  controller.abort();
  await expect(hashing).rejects.toThrow();
  await drive.write("small.txt", "small");
  expect(
    await FileHash.of(
      "small.txt",
      drive.absolute("small.txt"),
      new AbortController().signal,
    ),
  ).toEqual({ kind: "ready", sha256: sha256("small") });
});
