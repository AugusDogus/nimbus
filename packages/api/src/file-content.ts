import * as Text from "./implementation/text";
import type { TextRead } from "./contracts/drive";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Access } from "./access";
import { getDataRoot } from "./data-root";
import { DriveFile } from "./drive-file";
import type { FileEntry } from "./file-browser";
import { publishFileEvent } from "./file-events";
import * as Staged from "./implementation/staged-file";
import { ActivityActor, FileActivityQueue } from "./file-activity";
import { runDrive } from "./drive-runtime";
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
export function commitStagedFile(
  credentials: Staged.Credentials,
  requested: string,
  staged: StagedFile,
  accepts: (current: FileEntry | null) => boolean,
): Promise<WriteOutcome> {
  return runDrive(
    Staged.commit(
      credentials,
      requested,
      staged,
      accepts,
      (target, access, replaced, ts) => {
        publishFileEvent({
          path: target.absolute,
          event: replaced ? "change" : "rename",
          ts,
        });
        FileActivityQueue.record(
          target.relative,
          ActivityActor.of(access.user),
          {
            action: replaced ? "edited" : "uploaded",
          },
        );
      },
    ),
  );
}
