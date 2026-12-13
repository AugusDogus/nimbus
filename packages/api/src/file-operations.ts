import { runDrive, driveError } from "./drive-runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TRPCError } from "@trpc/server";
import { DriveFailure } from "./contracts/drive";
import {
  NameTaken,
  nameTakenMessage,
  PartwayFailure,
  TransferCancelled,
} from "./contracts/transfers";
import { driveLayer } from "./safe-path";
import { TransferCancelledError } from "./transfer-cancel";
import { transferLayer } from "./transfer-host";
import * as Drive from "./implementation/drive";
import * as TransferFiles from "./implementation/transfer-files";
import * as Transfers from "./implementation/transfers";
import * as Trash from "./implementation/trash";
import * as Undo from "./implementation/undo-transfer";

export type {
  CopyDepth,
  CopyOptions,
  ExistingDestination,
  TransferOptions,
  UndoOutcome,
  UndoRefusal,
} from "./contracts/transfers";

export const safePath = (requested: string) =>
  runDrive(Drive.resolve(requested));

export const lexicalPath = (requested: string) =>
  Drive.Drive.use((drive) => drive.locate(requested)).pipe(
    Effect.provide(driveLayer),
    Effect.mapError(driveError),
    Effect.runSync,
  );

export const requireExisting = (requested: string) =>
  runDrive(Drive.existing(requested));

export class NameTakenError extends TRPCError {
  constructor() {
    super({
      code: "CONFLICT",
      message: nameTakenMessage,
    });
    this.name = "NameTakenError";
  }
}

export const requireMutableEffect = TransferFiles.mutable;
export const requireMutable = (relative: string) =>
  requireMutableEffect(relative).pipe(
    Effect.mapError(driveError),
    Effect.runSync,
  );

export class PartwayError extends Error {
  constructor(cause: unknown) {
    super("A step after a change on disk failed.", { cause });
    this.name = "PartwayError";
  }
}

const isNameTaken = Schema.is(NameTaken);
const isCancelled = Schema.is(TransferCancelled);
const isPartway = Schema.is(PartwayFailure);

export function transferError(
  error:
    | Parameters<typeof driveError>[0]
    | NameTaken
    | TransferCancelled
    | PartwayFailure,
) {
  if (isNameTaken(error))
    return new DriveFailure({
      operation: "check destination",
      cause: new NameTakenError(),
    });
  if (isCancelled(error))
    return new DriveFailure({
      operation: "cancel transfer",
      cause: new TransferCancelledError(),
    });
  if (isPartway(error))
    return new DriveFailure({
      operation: "complete transfer",
      cause: new PartwayError(error.cause),
    });
  return error;
}

export const requireUnusedEffect = (absolute: string) =>
  TransferFiles.unused(absolute).pipe(Effect.provide(transferLayer));
export const requireUnused = (absolute: string) =>
  runDrive(requireUnusedEffect(absolute).pipe(Effect.mapError(transferError)));

export const moveItemEffect = (...args: Parameters<typeof Transfers.move>) =>
  Transfers.move(...args).pipe(Effect.provide(transferLayer));
export const moveItem = (...args: Parameters<typeof Transfers.move>) =>
  runDrive(moveItemEffect(...args).pipe(Effect.mapError(transferError)));

export const copyItemEffect = (...args: Parameters<typeof Transfers.copy>) =>
  Transfers.copy(...args).pipe(Effect.provide(transferLayer));
export const copyItem = (...args: Parameters<typeof Transfers.copy>) =>
  runDrive(copyItemEffect(...args).pipe(Effect.mapError(transferError)));

export const undoTransferEffect = (
  ...args: Parameters<typeof Undo.undoTransfer>
) => Undo.undoTransfer(...args).pipe(Effect.provide(transferLayer));
export const undoTransfer = (...args: Parameters<typeof Undo.undoTransfer>) =>
  runDrive(undoTransferEffect(...args));

export const getOwnedTrashEffect = Trash.owned;
export const getOwnedTrash = (...args: Parameters<typeof Trash.owned>) =>
  runDrive(getOwnedTrashEffect(...args));

export const trashItemEffect = (...args: Parameters<typeof Trash.trash>) =>
  Trash.trash(...args).pipe(Effect.provide(transferLayer));
export const trashItem = (...args: Parameters<typeof Trash.trash>) =>
  runDrive(trashItemEffect(...args).pipe(Effect.mapError(transferError)));

export const restoreItemEffect = (...args: Parameters<typeof Trash.restore>) =>
  Trash.restore(...args).pipe(
    Effect.provide(transferLayer),
    Effect.mapError(transferError),
  );
export const restoreItem = (...args: Parameters<typeof Trash.restore>) =>
  runDrive(restoreItemEffect(...args));

export const purgeItemEffect = (...args: Parameters<typeof Trash.purge>) =>
  Trash.purge(...args).pipe(Effect.provide(transferLayer));
export const purgeItem = (...args: Parameters<typeof Trash.purge>) =>
  runDrive(purgeItemEffect(...args));
