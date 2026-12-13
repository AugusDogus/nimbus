import { z } from "zod";
import { protectedProcedure, router } from "@nimbus/api";
import { permissionFor } from "@nimbus/api/access";
import { FileVersions } from "@nimbus/api/file-versions";
import { readableFile } from "@nimbus/api/versions-router";
import { ListeningStore } from "./listening-store";
import { saveListeningInput } from "./contracts/listening";
import { db } from "./db";
import { MediaCache } from "./media-cache";
import { FileDetails } from "./file-details";
import { FileHash } from "./file-hash";
import { FilePanel } from "./file-panel";

const pathInput = z.object({ path: z.string() });

/**
 * What a file's preview shows beside it. Every procedure requires read access to the item, as
 * downloading it does, before it is looked up; sharing details need what the share dialog
 * needs. Nothing here is reachable without a session.
 */
export const detailsRouter = router({
  info: protectedProcedure.input(pathInput).query(async ({ ctx, input }) => {
    const target = await readableFile(ctx.access, input.path);
    const [bookmarks, versions] = await Promise.all([
      ctx.drive.listBookmarks(ctx.access.user.id),
      FileVersions.history(ctx.drive.versions, target.relative),
    ]);
    return {
      modified: target.stats.mtimeMs,
      // Some filesystems record no birth time; then none is shown rather than a guess.
      created: target.stats.birthtimeMs > 0 ? target.stats.birthtimeMs : null,
      size: target.stats.size,
      starred: bookmarks.some(
        (bookmark) => bookmark.path === target.relative && bookmark.starred,
      ),
      versions: versions.length,
      permission: permissionFor(ctx.access, target.relative),
    };
  }),
  listening: protectedProcedure
    .input(pathInput)
    .query(async ({ ctx, input }) => {
      const target = await readableFile(ctx.access, input.path);
      return ListeningStore.load(
        db,
        ListeningStore.book(target, ctx.access.user.id),
      );
    }),
  saveListening: protectedProcedure
    .input(saveListeningInput)
    .mutation(async ({ ctx, input }) => {
      const target = await readableFile(ctx.access, input.path);
      return ListeningStore.save(
        db,
        ListeningStore.book(target, ctx.access.user.id),
        input,
      );
    }),
  media: protectedProcedure.input(pathInput).query(async ({ ctx, input }) => {
    const target = await readableFile(ctx.access, input.path);
    return FileDetails.media(
      target.relative,
      target.absolute,
      MediaCache.current(),
    );
  }),
  /**
   * Where a photo was taken. Never part of `media`: the client asks for it on a press, each
   * time, and keeps no copy.
   */
  place: protectedProcedure.input(pathInput).query(async ({ ctx, input }) => {
    const target = await readableFile(ctx.access, input.path);
    return (await FileDetails.of(target.relative, target.absolute)).place;
  }),
  hash: protectedProcedure
    .input(pathInput)
    .query(async ({ ctx, input, signal }) => {
      const target = await readableFile(ctx.access, input.path);
      return FileHash.of(
        target.relative,
        target.absolute,
        signal ?? new AbortController().signal,
      );
    }),
  sharing: protectedProcedure.input(pathInput).query(async ({ ctx, input }) => {
    const target = await FilePanel.readableItem(ctx.access, input.path);
    return FilePanel.sharingOf(ctx.drive, ctx.access, target.relative);
  }),
  activity: protectedProcedure
    .input(
      pathInput.extend({
        // Ids at or below zero are earlier history read from the audit log.
        before: z.number().int().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    )
    .query(async ({ ctx, input }) => {
      const target = await FilePanel.readableItem(ctx.access, input.path);
      return FilePanel.activityOf(db, ctx.drive, ctx.access, target.relative, {
        before: input.before,
        limit: input.limit,
      });
    }),
});
