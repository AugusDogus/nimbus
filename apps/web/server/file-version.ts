import type { Stats } from "node:fs";

/**
 * Which version of a file an open descriptor reads, as a public link's proofs name it: size,
 * modification time and change time, from the descriptor's own stats. Stronger than a drive
 * ETag, which has only size and modification time: a program can give new content the old
 * ones, but not the old change time, which every write and every rename onto the path moves.
 * Public links send `etag` instead, so their ranges name the version as their proofs do.
 *
 * Device and inode are left out on purpose. Unraid user shares (shfs, FUSE) may number inodes
 * differently after a remount, which would end every proof for content that did not change,
 * and the change time already tells a file renamed over the path from the one it replaced.
 * Birth time is left out too: some FUSE filesystems report none, and it never moves on a write.
 *
 * Fails closed, never open: anything else that moves the change time, such as a permission
 * change or a new hard link, ends the proof, and the visitor's next whole view counts again.
 * Times are milliseconds with a fractional part, exact to well under a microsecond.
 */
export type FileVersion = string;

const of = (stats: Pick<Stats, "size" | "mtimeMs" | "ctimeMs">): FileVersion =>
  `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;

export const FileVersion = {
  of,
  /**
   * A strong ETag naming the version itself, for responses whose ranges continue a proof of
   * it: a range asked for with If-Range or If-Match of another version then fails as a
   * precondition, before anything decides whether it counts.
   */
  etag: (stats: Pick<Stats, "size" | "mtimeMs" | "ctimeMs">) =>
    `"${of(stats)}"`,
} as const;
