import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/**
 * A readers-writer lock between Playwright workers, for what every account on the e2e server
 * shares. Every test holds it shared while it runs; a test that changes something server-wide,
 * such as sharing the folder that holds every home, holds it exclusively and so runs with no
 * other test beside it. A waiting exclusive hold keeps new shared holds out, so it is not
 * starved.
 *
 * Its files live beside the server's data root, in the folder the e2e server removes when it
 * stops, so a hold a crashed worker left behind ends with that server.
 */
export type TestLock = "shared" | "exclusive";

const pollMs = 50;

const pause = () => new Promise((resolve) => setTimeout(resolve, pollMs));

async function directory() {
  const port = process.env.NIMBUS_E2E_PORT ?? "3100";
  const manifest = path.join(os.tmpdir(), `nimbus-e2e-${port}.json`);
  const { dataRoot } = z
    .object({ dataRoot: z.string() })
    .parse(JSON.parse(await readFile(manifest, "utf8")));
  const lock = path.join(path.dirname(dataRoot), "test-lock");
  await mkdir(path.join(lock, "shared"), { recursive: true });
  return lock;
}

async function exists(file: string) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

async function holdShared(lock: string) {
  const writer = path.join(lock, "exclusive");
  const mine = path.join(lock, "shared", randomUUID());
  for (;;) {
    if (await exists(writer)) {
      await pause();
      continue;
    }
    await (await open(mine, "wx")).close();
    // An exclusive hold taken between the check and the write waits for this file; step aside.
    if (!(await exists(writer))) return () => rm(mine, { force: true });
    await rm(mine, { force: true });
    await pause();
  }
}

async function holdExclusive(lock: string) {
  const writer = path.join(lock, "exclusive");
  for (;;) {
    try {
      await (await open(writer, "wx")).close();
      break;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      )
        throw error;
      await pause();
    }
  }
  while ((await readdir(path.join(lock, "shared"))).length > 0) await pause();
  return () => rm(writer, { force: true });
}

export const TestLock = {
  /** Takes the lock as `kind`, waiting as long as it must; call the result to let it go. */
  acquire: async (kind: TestLock): Promise<() => Promise<void>> => {
    const lock = await directory();
    return kind === "exclusive" ? holdExclusive(lock) : holdShared(lock);
  },
} as const;
