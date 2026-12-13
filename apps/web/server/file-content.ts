import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The HTTP response derives ETags from the native descriptor's stats.
import type * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exclusive creation and fsync must preserve native filesystem failures.
import * as NodeFSP from "node:fs/promises";
import { TRPCError } from "@trpc/server";
import { fileTag } from "@nimbus/api/file-content";
import { Drive, DriveFailure, io, runDrive } from "@nimbus/api/drive-runtime";
import { EditLimits } from "@/lib/edit-limits";
import { EditorStaging, save } from "./implementation/editor-save";

export const fileETag = (stats: Pick<NodeFS.Stats, "mtimeMs" | "size">) =>
  fileTag({ mtime: stats.mtimeMs, size: stats.size });

export const MAX_EDIT_BYTES = EditLimits.save;

export class PreconditionFailedError extends TRPCError {
  constructor() {
    super({
      code: "PRECONDITION_FAILED",
      message:
        "This file changed after you opened it. Your edits were not saved and the file on the server is unchanged. Copy your changes, reopen the file, and apply them again.",
    });
    this.name = "PreconditionFailedError";
  }
}

const staging = Layer.effect(
  EditorStaging,
  Effect.gen(function* () {
    const drive = yield* Drive;
    const random = yield* SecureRandom.SecureRandom;
    const open = Effect.fn("EditorStaging.open")(function* () {
      const directory = drive.join(drive.root(), ".nimbus/uploads");
      yield* io("create editor staging directory", () =>
        NodeFSP.mkdir(directory, { recursive: true }),
      );
      const path = drive.join(directory, `${yield* random.uuidV4()}.edit`);
      const file = yield* io("open staged edit", () =>
        NodeFSP.open(path, "wx"),
      );
      return {
        staged: { path, discard: () => NodeFSP.rm(path, { force: true }) },
        write: (bytes: Uint8Array) =>
          io("write edited bytes", () => file.writeFile(bytes)),
        sync: io("sync staged edit", () => file.sync()),
        close: io("close staged edit", () => file.close()),
      };
    });
    return EditorStaging.of({ open: open() });
  }),
).pipe(Layer.provide(SecureRandom.layerWebCrypto));

type Input = Omit<Parameters<typeof save>[0], "maxBytes"> & {
  maxBytes?: number;
};

export const saveFileContentEffect = ({
  maxBytes = MAX_EDIT_BYTES,
  ...edit
}: Input) =>
  save({ ...edit, maxBytes }).pipe(
    Effect.provide(staging),
    Effect.catchTags({
      EditConflict: () =>
        new DriveFailure({
          operation: "check edited file tag",
          cause: new PreconditionFailedError(),
        }),
      EditTooLarge: ({ maxBytes }) =>
        new DriveFailure({
          operation: "limit edited file size",
          cause: new TRPCError({
            code: "PAYLOAD_TOO_LARGE",
            message:
              maxBytes === EditLimits.save
                ? EditLimits.tooLarge()
                : `Edited files can be at most ${EditLimits.megabytes(maxBytes)} MB. The file on the server is unchanged. Shorten the text, or download the file and edit it on your device.`,
          }),
        }),
    }),
  );

export const saveFileContent = (input: Input) =>
  runDrive(saveFileContentEffect(input));
