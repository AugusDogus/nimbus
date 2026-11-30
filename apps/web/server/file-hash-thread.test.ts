import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileHashThread,
  type FileHashInbound,
  type FileHashOutbound,
  type FileHashPort,
} from "./file-hash-thread";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp("/var/tmp/nimbus-hash-thread-");
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const spawn = () =>
  new Worker(new URL("./file-hash.thread.ts", import.meta.url), {
    type: "module",
  });

test("hashes an open descriptor on the thread", async () => {
  const file = path.join(directory, "a.bin");
  await writeFile(file, "a".repeat(3 * 1024 * 1024 + 5));
  const handle = await open(file);
  try {
    expect(
      await FileHashThread.start(spawn).hash(
        handle.fd,
        new AbortController().signal,
      ),
    ).toBe(
      createHash("sha256")
        .update("a".repeat(3 * 1024 * 1024 + 5))
        .digest("hex"),
    );
  } finally {
    await handle.close();
  }
});

test("a cancel stops the thread between reads, and settles once it has stopped reading", async () => {
  const file = path.join(directory, "large.bin");
  await writeFile(file, Buffer.alloc(128 * 1024 * 1024, 1));
  const handle = await open(file);
  try {
    const thread = FileHashThread.start(spawn);
    const controller = new AbortController();
    const hashing = thread.hash(handle.fd, controller.signal);
    setTimeout(() => controller.abort(new Error("Left.")), 5);
    await expect(hashing).rejects.toThrow("Left.");
    // The same thread goes on to the next file.
    await writeFile(path.join(directory, "small.txt"), "small");
    const small = await open(path.join(directory, "small.txt"));
    expect(await thread.hash(small.fd, new AbortController().signal)).toBe(
      createHash("sha256").update("small").digest("hex"),
    );
    await small.close();
  } finally {
    await handle.close();
  }
});

test("when the thread dies, hashes in progress fail and the next one starts a new thread", async () => {
  const ports: {
    port: FileHashPort;
    sent: FileHashInbound[];
  }[] = [];
  const thread = FileHashThread.start(() => {
    const sent: FileHashInbound[] = [];
    const port: FileHashPort = {
      postMessage: (message) => sent.push(message),
      terminate: () => undefined,
      onmessage: null,
      onerror: null,
    };
    ports.push({ port, sent });
    return port;
  });
  const signal = new AbortController().signal;
  const first = thread.hash(3, signal);
  ports[0]?.port.onerror?.(new ErrorEvent("error", { message: "crashed" }));
  await expect(first).rejects.toThrow("checksum thread stopped unexpectedly");
  const second = thread.hash(3, signal);
  expect(ports).toHaveLength(2);
  const [message] = ports[1]?.sent ?? [];
  if (message?.type !== "hash") throw new Error("No hash was asked for.");
  const reply: FileHashOutbound = {
    type: "hashed",
    id: message.id,
    sha256: "digest",
  };
  ports[1]?.port.onmessage?.(new MessageEvent("message", { data: reply }));
  expect(await second).toBe("digest");
});
