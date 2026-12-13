import { TRPCError } from "@trpc/server";
import * as Effect from "effect/Effect";
import { DriveFailure } from "./contracts/drive";
import { runDrive } from "./drive-runtime";
import * as Trash from "./implementation/trash";
import { transferLayer } from "./transfer-host";

export const emptyTrashEffect = (...args: Parameters<typeof Trash.empty>) =>
  Trash.empty(...args).pipe(
    Effect.provide(transferLayer),
    Effect.catchTags({
      EmptyTrashFailure: ({ deleted, total, path, cause }) =>
        new DriveFailure({
          operation: "empty trash",
          cause: new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: `Emptied ${deleted} of ${total} trash items, then could not delete "${path}". The remaining items are still in trash. Try again, and check the server log if it keeps failing.`,
            cause,
          }),
        }),
    }),
  );

export const emptyTrash = (...args: Parameters<typeof Trash.empty>) =>
  runDrive(emptyTrashEffect(...args));
