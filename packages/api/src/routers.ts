import { tracked } from "@trpc/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import { appPasswordsRouter } from "./app-passwords-router";
import { catalogRouter } from "./catalog-router";
import { UserPreferences, verifySession } from "./context";
import { ListingInput } from "./contracts/drive";
import * as Files from "./contracts/files";
import type { FileUpdate } from "./contracts/file-events";
import { StorageReport } from "./contracts/storage";
import { getDataRoot } from "./data-root";
import { driveError, driveLayer, runDrive } from "./drive-runtime";
import { fileEventStream } from "./file-events";
import { transferError, trashItem } from "./file-operations";
import { fileRequestsRouter } from "./file-requests-router";
import { authorizeAdmin } from "./implementation/access";
import { check } from "./implementation/drive";
import * as FileTransfers from "./implementation/file-transfers";
import { makeFileUpdates } from "./implementation/file-updates";
import * as Folders from "./implementation/folders";
import { listing } from "./implementation/listing";
import * as Preferences from "./implementation/preferences";
import { createCallerFactory, protectedProcedure, router } from "./index";
import { managementRouter, trashRouter } from "./management-router";
import { sharesRouter } from "./shares-router";
import { storageReportEffect } from "./storage";
import { TransferCancel } from "./transfer-cancel";
import { transferLayer } from "./transfer-host";
import { versionsRouter } from "./versions-router";

export { UNDO_BATCH } from "./contracts/files";
export type TransferOutcome = Effect.Success<
  ReturnType<typeof FileTransfers.transfer>
>;
export { SESSION_RECHECK_MS } from "./implementation/file-updates";

const updates = makeFileUpdates();
const updatesLayer = Layer.merge(driveLayer, Path.layer);
const trackUpdate = (update: FileUpdate) =>
  tracked(
    update.kind === "resync"
      ? `${update.ts}:resync`
      : `${update.ts}:${update.path}:${update.action}`,
    update,
  );

export const appRouter = router({
  access: managementRouter,
  shares: sharesRouter,
  fileRequests: fileRequestsRouter,
  versions: versionsRouter,
  trash: trashRouter,
  appPasswords: appPasswordsRouter,
  catalog: catalogRouter,
  prefs: router({
    get: protectedProcedure.query(({ ctx }) =>
      runDrive(Preferences.get(ctx.preferences, ctx.access.user.id)),
    ),
    set: protectedProcedure
      .input(UserPreferences)
      .mutation(({ ctx, input }) =>
        runDrive(Preferences.set(ctx.preferences, ctx.access.user.id, input)),
      ),
  }),
  files: router({
    storage: protectedProcedure.output(StorageReport).query(({ ctx }) =>
      authorizeAdmin(ctx.access).pipe(
        Effect.andThen(() => storageReportEffect(getDataRoot())),
        Effect.mapError((error) =>
          Predicate.isTagged(error, "UsageUnavailable")
            ? error.cause
            : driveError(error),
        ),
        Effect.runPromise,
      ),
    ),
    list: protectedProcedure
      .input(ListingInput)
      .query(({ ctx, input }) =>
        runDrive(
          listing(
            ctx.drive,
            ctx.access,
            input.path ?? "",
            input.includeStats ?? false,
          ),
        ),
      ),
    destination: protectedProcedure
      .input(Files.pathInput)
      .query(({ ctx, input }) =>
        runDrive(Folders.destination(ctx.access, input.path)),
      ),
    createFolder: protectedProcedure
      .input(Files.folderInput)
      .mutation(({ ctx, input }) =>
        runDrive(
          Folders.create(
            ctx.drive,
            ctx.access,
            input.path ?? "",
            input.name,
          ).pipe(Effect.provide(transferLayer)),
        ),
      ),
    rename: protectedProcedure
      .input(Files.renameInput)
      .mutation(({ ctx, input }) =>
        runDrive(
          FileTransfers.rename(
            ctx.drive,
            ctx.access,
            input.path,
            input.newName,
          ).pipe(Effect.provide(transferLayer), Effect.mapError(transferError)),
        ),
      ),
    move: protectedProcedure
      .input(Files.transferInput)
      .mutation(({ ctx, input }) =>
        runDrive(
          FileTransfers.transfer(ctx.drive, ctx.access, "move", input).pipe(
            Effect.provide(transferLayer),
          ),
        ),
      ),
    copy: protectedProcedure
      .input(Files.transferInput)
      .mutation(({ ctx, input }) =>
        runDrive(
          FileTransfers.transfer(ctx.drive, ctx.access, "copy", input).pipe(
            Effect.provide(transferLayer),
          ),
        ),
      ),
    cancelTransfer: protectedProcedure
      .input(Files.cancelInput)
      .mutation(({ ctx, input }) =>
        runDrive(
          check("cancel file transfer", () =>
            TransferCancel.cancel(ctx.access.user.id, input.transfer),
          ),
        ),
      ),
    undo: protectedProcedure
      .input(Files.undoInput)
      .mutation(({ ctx, input }) =>
        runDrive(
          FileTransfers.undo(ctx.drive, ctx.access, input.receipts).pipe(
            Effect.provide(transferLayer),
          ),
        ),
      ),
    delete: protectedProcedure
      .input(Files.pathInput)
      .mutation(({ ctx, input }) =>
        trashItem(ctx.drive, ctx.access, input.path),
      ),
    onChange: protectedProcedure
      .input(Files.watchInput)
      .subscription(({ ctx, input, signal }) => {
        if (!signal) return Stream.toAsyncIterable(Stream.empty);
        return updates(
          ctx.drive,
          ctx.access.user.id,
          input.path ?? "",
          verifySession(ctx.sessionStillValid),
          fileEventStream(signal),
        ).pipe(
          Stream.provide(updatesLayer),
          Stream.mapError(driveError),
          Stream.map(trackUpdate),
          Stream.toAsyncIterable,
        );
      }),
  }),
});

export type AppRouter = typeof appRouter;
export const createCaller = createCallerFactory(appRouter);
