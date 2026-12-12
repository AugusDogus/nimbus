import * as Effect from "effect/Effect";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem has no statfs or block counts.
import type * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Only Node statfs exposes available blocks excluding filesystem reserves.
import * as NodeFSP from "node:fs/promises";
import {
  CapacityUnavailable,
  type FilesystemCapacity as Capacity,
} from "./contracts/storage";
import { optionalCapacity } from "./implementation/storage";

export type FilesystemCapacity = Capacity;

function fromStats(
  stats: Pick<NodeFS.BigIntStatsFs, "bsize" | "blocks" | "bavail">,
): FilesystemCapacity | null {
  const zero = BigInt(0);
  const totalBytes = stats.bsize * stats.blocks;
  // external: Available blocks exclude filesystem reserves. A full disk may report a negative count.
  const availableBytes =
    stats.bavail > zero ? stats.bsize * stats.bavail : zero;
  if (
    stats.bsize <= zero ||
    totalBytes <= zero ||
    totalBytes > BigInt(Number.MAX_SAFE_INTEGER) ||
    availableBytes > totalBytes
  )
    return null;
  return {
    totalBytes: Number(totalBytes),
    availableBytes: Number(availableBytes),
  };
}

/**
 * Bytes that may still be promised to writes that land on every one of `filesystems`, keeping
 * `floor(totalBytes)` free on each: the least any of them can spare. Null when none was read.
 */
function spareBytes(
  filesystems: readonly (FilesystemCapacity | null)[],
  floor: (totalBytes: number) => number,
): number | null {
  const spare = filesystems.flatMap((capacity) =>
    capacity ? [capacity.availableBytes - floor(capacity.totalBytes)] : [],
  );
  return spare.length ? Math.min(...spare) : null;
}

/** Free space a write must leave on a filesystem: the larger of 1 GiB and 5% of the disk. */
const minimumFreeBytes = (totalBytes: number) =>
  Math.max(1024 ** 3, totalBytes * 0.05);

export const readCapacity = Effect.fn("Storage.capacity")(function* (
  directory: string,
) {
  const stats = yield* Effect.tryPromise({
    try: () => NodeFSP.statfs(directory, { bigint: true }),
    catch: (cause) => new CapacityUnavailable({ cause }),
  });
  return fromStats(stats);
});

export const FilesystemCapacity = {
  fromStats,
  spareBytes,
  minimumFreeBytes,
  /** Host capacity is optional on filesystems where statfs is unavailable. */
  read: (directory: string) =>
    Effect.runPromise(readCapacity(directory).pipe(optionalCapacity)),
} as const;

export { optionalCapacity };
export { CapacityUnavailable };
