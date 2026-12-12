import * as Text from "./implementation/text";
import type { TextRead } from "./contracts/drive";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Access } from "./access";
import { getDataRoot } from "./data-root";
import { DriveFile } from "./drive-file";
import { entryAt, type FileEntry } from "./file-browser";
import { publishFileEvent } from "./file-events";
import { mutateFiles } from "./file-mutations";
import { FileVersions, type ContentDrive } from "./file-versions";
import { ActivityActor, FileActivityQueue } from "./file-activity";
import { requireExisting, safePath } from "./file-operations";
import { isApiError, runDrive } from "./safe-path";
import { Staging } from "./staging";

export { fileTag } from "./implementation/text";
export type { TextRead };

/**
 * Read up to `maxBytes` of a UTF-8 text file from `offset`. Ranges end on a
 * character boundary, so consecutive reads via `nextOffset` reassemble the file.
 */
export function readFileText(
  access: Pick<Access, "require">,
  requested: string,
  range: { offset: number; maxBytes: number },
): Promise<TextRead> {
  return runDrive(
    Text.read(DriveFile.openForReading, access, requested, range),
  );
}

export type StagedFile = { path: string; discard: () => Promise<void> };

/**
 * Write content beside the drive's upload staging area, outside any lock, so a
 * slow transfer never blocks other mutations. Commit it with `commitStagedFile`.
 * Staging on the filesystem of `destination` (an absolute path already checked with
 * `safePath`), when given, avoids a copy at commit when it is a folder mounted inside
 * the drive.
 */
export async function stageFile(
  content: string | ReadableStream<Uint8Array> | null,
  destination?: string,
): Promise<StagedFile> {
  const directory =
    destination === undefined
      ? path.join(getDataRoot(), ".nimbus", "uploads")
      : await Staging.directoryFor(getDataRoot(), destination);
  await mkdir(directory, { recursive: true });
  const staged = path.join(directory, `${randomUUID()}.staged`);
  const discard = () => rm(staged, { force: true });
  try {
    await Bun.write(staged, new Response(content));
  } catch (error) {
    await discard();
    throw error;
  }
  return { path: staged, discard };
}

export type WriteOutcome =
  | { kind: "created" | "replaced"; entry: FileEntry }
  | { kind: "precondition_failed"; current: FileEntry | null }
  | { kind: "is_directory" }
  | { kind: "missing_parent" };

/**
 * Move staged content to `requested` inside the drive's mutation lock.
 * `authorize` runs inside the lock so revoked access or disabled accounts take
 * effect before anything changes. `accepts` decides from the current entry
 * (null when absent) whether the write may proceed, e.g. If-Match semantics.
 */
export async function commitStagedFile(
  credentials: {
    userId: string;
    lockTokens?: readonly string[];
    authorize: () => Promise<Access>;
    /** Keeps the replaced content as a version, and claims the path for a new file. */
    drive: ContentDrive;
  },
  requested: string,
  staged: StagedFile,
  accepts: (current: FileEntry | null) => boolean,
): Promise<WriteOutcome> {
  const initial = await safePath(requested);
  return mutateFiles(
    [initial.relative],
    { userId: credentials.userId, lockTokens: credentials.lockTokens },
    async () => {
      const access = await credentials.authorize();
      access.require(initial.relative, "write");
      const target = await safePath(initial.relative);
      let current: FileEntry | null = null;
      try {
        current = await entryAt(target.relative);
      } catch (error) {
        if (!isApiError(error, "NOT_FOUND")) throw error;
      }
      if (current?.type === "dir") return { kind: "is_directory" };
      if (!accepts(current)) return { kind: "precondition_failed", current };
      const parent = path.posix.dirname(target.relative);
      try {
        const folder = await requireExisting(parent === "." ? "" : parent);
        if (!folder.stats.isDirectory()) return { kind: "missing_parent" };
      } catch (error) {
        if (isApiError(error, "NOT_FOUND")) return { kind: "missing_parent" };
        throw error;
      }
      // Renames only work within a filesystem; a folder may be a mount inside the drive.
      const incoming = await Staging.onFilesystemOf(
        getDataRoot(),
        staged.path,
        target.absolute,
      );
      try {
        // The single commit point for staged content: a replaced file's content is kept as a version.
        await FileVersions.commitReplacement({
          drive: credentials.drive,
          dataRoot: getDataRoot(),
          path: target.relative,
          incoming: incoming.path,
          archivedBy: access.user.id,
        });
      } finally {
        await incoming.discard();
      }
      publishFileEvent({
        path: target.absolute,
        event: current ? "change" : "rename",
        ts: Date.now(),
      });
      // The editor, WebDAV PUT and MCP uploads all write here.
      FileActivityQueue.record(target.relative, ActivityActor.of(access.user), {
        action: current ? "edited" : "uploaded",
      });
      return {
        kind: current ? "replaced" : "created",
        entry: await entryAt(target.relative),
      };
    },
  );
}
