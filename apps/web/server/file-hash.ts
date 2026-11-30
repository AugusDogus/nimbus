import { DriveFile } from "@nimbus/api/drive-file";
import { FileHashThread } from "./file-hash-thread";
import { FileVersion } from "./file-version";
import { createLimiter } from "./thumbnails";

/** The largest file hashed on request; larger ones would hold a disk for minutes. */
export const HASH_LIMIT_BYTES = 16 * 1024 ** 3;

export type HashResult =
  | { kind: "ready"; sha256: string }
  | { kind: "too-large"; limit: number }
  /** The file was written while it was read, so the hash names no one version. */
  | { kind: "changed" };

// One file is read at a time, from start to end: hashes are asked for one by one, by a person.
const limit = createLimiter(
  1,
  8,
  "Nimbus is computing other checksums right now. Try again in a moment.",
);

// Reading and hashing run there, off the server's thread (see FileHashThread).
const thread = FileHashThread.start(
  () =>
    new Worker(new URL("./file-hash.thread.ts", import.meta.url), {
      type: "module",
      ref: false,
    }),
);

const hashes = new Map<string, string>();
const maxCached = 2_000;

/**
 * The SHA-256 of the file at `absolute` (`relative` in the drive), streamed from a descriptor
 * opened without following symlinks, on the checksum thread, and kept for that version of the
 * file. Stops when `signal` aborts. Callers authorize the read first.
 */
async function of(
  relative: string,
  absolute: string,
  signal: AbortSignal,
): Promise<HashResult> {
  const file = await DriveFile.openFile(absolute);
  try {
    if (file.stats.size > HASH_LIMIT_BYTES)
      return { kind: "too-large", limit: HASH_LIMIT_BYTES };
    const key = `${relative}\0${FileVersion.of(file.stats)}`;
    const known = hashes.get(key);
    if (known) return { kind: "ready", sha256: known };
    return await limit(async () => {
      const sha256 = await thread.hash(file.handle.fd, signal);
      if (
        FileVersion.of(await file.handle.stat()) !== FileVersion.of(file.stats)
      )
        return { kind: "changed" } as const;
      hashes.set(key, sha256);
      if (hashes.size > maxCached) {
        const oldest = hashes.keys().next().value;
        if (oldest !== undefined) hashes.delete(oldest);
      }
      return { kind: "ready", sha256 } as const;
    }, signal);
  } finally {
    await file.handle.close();
  }
}

export const FileHash = { of } as const;
