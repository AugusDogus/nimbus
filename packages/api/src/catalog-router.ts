import path from "node:path";
import { permissionFor } from "./access";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { entryAt } from "./file-browser";
import type { Bookmark } from "./drive-store";
import type { HistoryEntry } from "./search-index";
import { MAX_SEALED_CURSOR } from "./search-cursor";
import { searchEntries } from "./search-service";
import { searchContent } from "./content-search";
import { safePath } from "./file-operations";
import { Homes } from "./homes";
import { isApiError, isWithinPath } from "./safe-path";
import { protectedProcedure, router } from "./index";

/** Opens that count toward ranking: the most recent ones, and every starred one. */
const HISTORY_LIMIT = 500;

/** The caller's bookmarks as search history, newest first. */
function searchHistory(bookmarks: readonly Bookmark[]): HistoryEntry[] {
  return [...bookmarks]
    .sort(
      (a, b) =>
        Number(b.starred) - Number(a.starred) || b.accessedAt - a.accessedAt,
    )
    .slice(0, HISTORY_LIMIT)
    .map((bookmark) => ({
      path: bookmark.path,
      openedAt: bookmark.accessedAt,
      visits: bookmark.visits,
      starred: bookmark.starred,
    }));
}

export const catalogRouter = router({
  /**
   * What others shared with the caller: every grant except the caller's own home folder. Each
   * item names its `owner`, the account whose home folder holds it, or null for an item outside
   * every home.
   */
  shared: protectedProcedure.query(async ({ ctx }) => {
    const isFixed = await Homes.protection(ctx.drive);
    const home = await ctx.drive.homeOf(ctx.access.user.id);
    const homes = await ctx.drive.listHomes();
    const names = new Map(
      (await ctx.drive.listUsers()).map((user) => [user.id, user.name]),
    );
    const ownerOf = (path: string) => {
      const holder = homes.find((each) => isWithinPath(each.path, path));
      return holder ? (names.get(holder.userId) ?? null) : null;
    };
    const entries = [];
    for (const path of new Set(ctx.access.grants.map((grant) => grant.path))) {
      if (home !== null && isWithinPath(home, path)) continue;
      try {
        entries.push({
          ...(await entryAt(path)),
          permission: permissionFor(ctx.access, path),
          fixed: isFixed(path),
          owner: ownerOf(path),
        });
      } catch (error) {
        if (!isApiError(error, "NOT_FOUND")) throw error;
      }
    }
    return entries;
  }),
  search: protectedProcedure
    .input(
      z.object({
        query: z.string().trim().min(1).max(200),
        path: z.string().default(""),
        limit: z.number().int().min(1).max(200).default(50),
        /** "instant" for names only while typing; "full" adds the words layer and paging. */
        depth: z.enum(["instant", "full"]).default("full"),
        /** `next` from the previous page. */
        cursor: z.string().max(MAX_SEALED_CURSOR).optional(),
      }),
    )
    .query(async ({ ctx, input, signal }) => {
      // Resolving a path looks at the disk (for symlinks), which would tell a
      // caller about folders it may not read. Search finds nothing there, so
      // answer that first, from the path as written.
      const written = path.posix
        .normalize(input.path)
        .replace(/^(\.\/|\/)+|\/+$/g, "");
      const relative = written === "." ? "" : written;
      // Only a way out of the drive skips this: `safePath` refuses it anyway.
      const outside = relative === ".." || relative.startsWith("../");
      if (!outside && !ctx.access.canBrowse(relative))
        return {
          entries: [],
          truncated: false,
          total: 0,
          next: null,
          restarted: false,
          complete: true,
        };
      const target = await safePath(input.path);
      const result = await searchEntries(
        ctx.access,
        target.relative,
        input.query,
        input.limit,
        {
          depth: input.depth,
          cursor: input.cursor,
          history: searchHistory(
            await ctx.drive.listBookmarks(ctx.access.user.id),
          ),
          signal,
        },
      );
      const isFixed = await Homes.protection(ctx.drive);
      return {
        ...result,
        entries: result.entries.map((entry) => ({
          ...entry,
          permission: permissionFor(ctx.access, entry.path),
          fixed: isFixed(entry.path),
        })),
      };
    }),
  /**
   * Files under `path` found by their text, best first, each with the passage that matched:
   * by the words of `query` and, where the server has search by meaning, by what it means
   * (content-search.ts). Only files the caller can read are searched, counted or shown. The
   * query is kept as typed: a last word not yet followed by a space also finds the longer words
   * it begins.
   */
  searchText: protectedProcedure
    .input(
      z.object({
        query: z
          .string()
          .max(200)
          .refine((query) => query.trim() !== "", "Type something to search."),
        path: z.string().default(""),
        limit: z.number().int().min(1).max(100).default(50),
        /** How many matches earlier pages showed. */
        offset: z.number().int().min(0).max(10_000).default(0),
      }),
    )
    .query(async ({ ctx, input, signal }) => {
      // As in `search`: a folder the caller may not browse is answered from its path alone.
      const written = path.posix
        .normalize(input.path)
        .replace(/^(\.\/|\/)+|\/+$/g, "");
      const relative = written === "." ? "" : written;
      const outside = relative === ".." || relative.startsWith("../");
      if (!outside && !ctx.access.canBrowse(relative))
        return { entries: [], total: 0, more: false, complete: true };
      const target = await safePath(input.path);
      const result = await searchContent(
        ctx.access,
        target.relative,
        input.query,
        { limit: input.limit, offset: input.offset },
        signal,
      );
      const isFixed = await Homes.protection(ctx.drive);
      return {
        ...result,
        entries: result.entries.map((entry) => ({
          ...entry,
          permission: permissionFor(ctx.access, entry.path),
          fixed: isFixed(entry.path),
        })),
      };
    }),
  /**
   * Folders the caller can move or copy into whose names match `query`, across everything
   * the caller can browse. Files and folders without write access are filtered out by the
   * index before it applies `limit`.
   */
  destinations: protectedProcedure
    .input(
      z.object({
        query: z.string().trim().min(1).max(200),
        limit: z.number().int().min(1).max(50).default(30),
      }),
    )
    .query(async ({ ctx, input, signal }) => {
      const result = await searchEntries(
        ctx.access,
        "",
        input.query,
        input.limit,
        {
          depth: "full",
          history: searchHistory(
            await ctx.drive.listBookmarks(ctx.access.user.id),
          ),
          signal,
          find: "destinations",
        },
      );
      const isFixed = await Homes.protection(ctx.drive);
      return {
        complete: result.complete,
        truncated: result.truncated,
        entries: result.entries.flatMap((entry) =>
          entry.type === "dir"
            ? [
                {
                  name: entry.name,
                  path: entry.path,
                  permission: permissionFor(ctx.access, entry.path),
                  fixed: isFixed(entry.path),
                },
              ]
            : [],
        ),
      };
    }),
  bookmarks: protectedProcedure.query(async ({ ctx }) => {
    const isFixed = await Homes.protection(ctx.drive);
    const results = [];
    for (const bookmark of await ctx.drive.listBookmarks(ctx.access.user.id)) {
      if (!ctx.access.canBrowse(bookmark.path)) continue;
      try {
        results.push({
          ...(await entryAt(bookmark.path)),
          permission: permissionFor(ctx.access, bookmark.path),
          fixed: isFixed(bookmark.path),
          starred: bookmark.starred,
          accessedAt: bookmark.accessedAt,
        });
      } catch (error) {
        if (!isApiError(error, "NOT_FOUND")) throw error;
      }
    }
    return results.sort((a, b) => b.accessedAt - a.accessedAt);
  }),
  bookmark: protectedProcedure
    .input(z.object({ path: z.string(), starred: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const target = await safePath(input.path);
      if (!ctx.access.canBrowse(target.relative))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This folder is not shared with you.",
        });
      await entryAt(target.relative);
      // Starring is not an open; every other call records one.
      await ctx.drive.recordBookmark(
        ctx.access.user.id,
        target.relative,
        input.starred === undefined
          ? { type: "open" }
          : { type: "star", starred: input.starred },
        Date.now(),
      );
    }),
});
