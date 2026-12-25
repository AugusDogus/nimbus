import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TRPCError } from "@trpc/server";
import { constants } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PartwayFailure } from "./contracts/transfers";
import { DriveFile } from "./drive-file";
import * as Changes from "./implementation/changes";
import { check, io } from "./implementation/drive";
import { TransferFiles } from "./implementation/transfer-files";
import { PendingChanges } from "./pending-changes";
import { isFsError } from "./safe-path";
import { Staging } from "./staging";
import { ItemIdentity } from "./transfer-receipt";

const crossDevice = (source: string, target: string) => {
  const parent = path.posix.dirname(target);
  return new TRPCError({
    code: "BAD_REQUEST",
    message: `“${path.posix.basename(source)}” is on a different disk or share from ${parent === "." ? "the top folder" : `“${path.posix.basename(parent)}”`}, so Nimbus cannot move it there in one step. Nothing was changed. Copy it there instead, then move the original to trash once you have checked the copy.`,
  });
};

const trashElsewhere = (item: string) =>
  new TRPCError({
    code: "BAD_REQUEST",
    message: `“${path.posix.basename(item)}” is on a different disk or share from Nimbus’s trash, so it cannot be moved to trash. Nothing was changed. Ask a server administrator to delete it on the server.`,
  });

const restoreElsewhere = () =>
  new TRPCError({
    code: "BAD_REQUEST",
    message:
      "The folder this item was in is now on a different disk or share from Nimbus’s trash, so it cannot be restored there. Nothing was changed, and the item is still in trash. Ask a server administrator to move it on the server.",
  });

const moveError = (cause: unknown, from: string, to: string) =>
  isFsError(cause, "EXDEV") ? crossDevice(from, to) : cause;

const isPartway = Schema.is(PartwayFailure);
const id = Effect.sync(() => randomUUID());
const copyMode = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE;
const remove = (absolute: string) =>
  io("remove transfer payload", () =>
    rm(absolute, { recursive: true, force: true }),
  );

const stage = Effect.fn("TransferFiles.stage")(function* (
  root: string,
  target: string,
) {
  const directory = yield* io("prepare staging on destination filesystem", () =>
    Staging.directoryFor(root, target),
  );
  const staging = path.join(directory, `${yield* id}.copy`);
  const release = yield* check("hold staged copy", () => Staging.hold(staging));
  return {
    path: staging,
    release: remove(staging).pipe(
      Effect.catch((error) =>
        Effect.logError(
          "Could not remove a copy's staging folder.",
          error.cause,
        ),
      ),
      Effect.ensuring(Effect.sync(release)),
    ),
  };
});

export const transferLayer = Layer.succeed(TransferFiles, {
  id,
  stage,
  remove,
  stat: (absolute) =>
    io("inspect transfer destination", () => lstat(absolute)).pipe(
      Effect.catchIf(
        ({ cause }) => isFsError(cause, "ENOENT"),
        () => Effect.succeed(null),
      ),
    ),
  copy: (from, to) =>
    io("copy drive file", () => DriveFile.copy(from, to, copyMode)),
  mkdir: (absolute, recursive = false) =>
    io("create transfer directory", () => mkdir(absolute, { recursive })).pipe(
      Effect.asVoid,
    ),
  rename: (from, to) =>
    io("publish staged copy", () => DriveFile.renameChecked(from, to)),
  moveError,
  identity: ItemIdentity.identityEffect,
  match: ItemIdentity.matchEffect,
  relocate: (store, change) =>
    Changes.relocate(store, change, {
      identity: PendingChanges.identityAt,
      rename: DriveFile.renameChecked,
      partway: (cause) => new PartwayFailure({ cause }),
      moveError,
      trashError: (cause, item) =>
        isFsError(cause, "EXDEV") ? trashElsewhere(item) : cause,
      restoreError: (cause) =>
        isFsError(cause, "EXDEV") ? restoreElsewhere() : cause,
    }).pipe(
      Effect.mapError((error) =>
        isPartway(error.cause) ? error.cause : error,
      ),
    ),
});
