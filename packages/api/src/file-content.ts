import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Staging and cleanup must retain native filesystem error codes.
import * as NodeFSP from "node:fs/promises";
import type { Access } from "./access";
import type { TextRead, FileEntry } from "./contracts/drive";
import { DriveFile } from "./drive-file";
import { publishFileEvent } from "./file-events";
import type { MutationCredentials } from "./file-mutations";
import type { ContentDrive } from "./file-versions";
import { Drive, io } from "./implementation/drive";
import * as Staged from "./implementation/staged-file";
import * as Text from "./implementation/text";
import { ActivityActor, FileActivityQueue } from "./file-activity";
import { runDrive } from "./drive-runtime";
import { Staging } from "./staging";

export { fileTag } from "./implementation/text";
export type { TextRead };

export const readFileTextEffect = (
  access: Pick<Access, "can">,
  requested: string,
  range: { offset: number; maxBytes: number },
) => Text.read(DriveFile.openForReading, access, requested, range);

export const readFileText = (...args: Parameters<typeof readFileTextEffect>) =>
  runDrive(readFileTextEffect(...args));

export type StagedFile = { path: string; discard: () => Promise<void> };

export const stageFileEffect = Effect.fn("StagedFile.stage")(function* (
  content: string | ReadableStream<Uint8Array> | null,
  destination?: string,
) {
  const drive = yield* Drive;
  const root = drive.root();
  const directory =
    destination === undefined
      ? drive.join(drive.join(root, ".nimbus"), "uploads")
      : yield* io("locate staging directory", () =>
          Staging.directoryFor(root, destination),
        );
  yield* io("create staging directory", () =>
    NodeFSP.mkdir(directory, { recursive: true }),
  );
  const random = yield* SecureRandom.SecureRandom;
  const staged = drive.join(directory, `${yield* random.uuidV4()}.staged`);
  const discard = () => NodeFSP.rm(staged, { force: true });
  // external: Bun.write owns the stream until settlement. Never unlink an in-flight upload.
  yield* io("write staged file", () =>
    Bun.write(staged, new Response(content)),
  ).pipe(
    Effect.tapError(() => io("discard incomplete staging file", discard)),
    Effect.uninterruptible,
  );
  return { path: staged, discard };
}, Effect.provide(SecureRandom.layerWebCrypto));

export const stageFile = (
  ...args: Parameters<typeof stageFileEffect>
): Promise<StagedFile> => runDrive(stageFileEffect(...args));

export type WriteOutcome =
  | { kind: "created" | "replaced"; entry: FileEntry }
  | { kind: "precondition_failed"; current: FileEntry | null }
  | { kind: "is_directory" }
  | { kind: "missing_parent" };

export const commitStagedFileEffect = <E, R>(
  credentials: Staged.Credentials<E, R>,
  requested: string,
  staged: StagedFile,
  accepts: (current: FileEntry | null) => boolean,
) =>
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
      FileActivityQueue.record(target.relative, ActivityActor.of(access.user), {
        action: replaced ? "edited" : "uploaded",
      });
    },
  );

export function commitStagedFile(
  credentials: MutationCredentials & {
    readonly drive: ContentDrive;
    readonly authorize: () => Promise<Access>;
  },
  requested: string,
  staged: StagedFile,
  accepts: (current: FileEntry | null) => boolean,
): Promise<WriteOutcome> {
  return runDrive(
    commitStagedFileEffect(
      {
        ...credentials,
        authorize: () =>
          io("reload write permissions", () => credentials.authorize()),
      },
      requested,
      staged,
      accepts,
    ),
  );
}
