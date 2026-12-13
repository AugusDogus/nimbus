import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  check,
  io,
  type DriveFailure,
  DriveRefusal,
  Drive,
} from "@nimbus/api/drive-runtime";
import type { DriveStore } from "@nimbus/api/drive-store";
import { entryAtEffect, type FileEntry } from "@nimbus/api/file-browser";
import {
  commitStagedFileEffect,
  type stageFileEffect,
  type StagedFile,
} from "@nimbus/api/file-content";
import { publishFileEvent } from "@nimbus/api/file-events";
import type { MutationCredentials } from "@nimbus/api/file-mutations";
import {
  copyItemEffect,
  moveItemEffect,
  trashItemEffect,
} from "@nimbus/api/file-operations";
import { VacantPath } from "@nimbus/api/vacant-path";
import type { serveFileEffect } from "../file-response";
import type { authenticate } from "./webdav-auth";

type Write = Effect.Effect<void, DriveFailure>;

type Host = {
  readonly serve: typeof serveFileEffect;
  readonly stage: typeof stageFileEffect;
  readonly mkdir: (path: string) => Write;
  readonly createEmpty: (path: string) => Write;
  readonly remove: (path: string) => Write;
  readonly setMtime: (path: string, mtime: Date) => Write;
};

export const makeFiles = (store: DriveStore, host: Host) => ({
  ...host,
  copy: copyItemEffect.bind(undefined, store),
  move: moveItemEffect.bind(undefined, store),
  trash: trashItemEffect.bind(undefined, store),
  claim: VacantPath.claimEffect.bind(undefined, store),
  properties: (paths: readonly string[]) =>
    io("load WebDAV properties", () => store.davProperties(paths)),
  patch: (...args: Parameters<DriveStore["patchDavProperties"]>) =>
    io("patch WebDAV properties", () => store.patchDavProperties(...args)),
  commit: (
    credentials: MutationCredentials,
    authorize: () => ReturnType<typeof authenticate>,
    target: string,
    staged: StagedFile,
    accepts: (current: FileEntry | null) => boolean,
  ) =>
    commitStagedFileEffect(
      { ...credentials, drive: store, authorize },
      target,
      staged,
      accepts,
    ),
});

export class WebDavFiles extends Context.Service<
  WebDavFiles,
  ReturnType<typeof makeFiles>
>()("@nimbus/web/server/implementation/webdav-files/WebDavFiles") {}

export const entryOrNull = (relative: string) =>
  entryAtEffect(relative).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? Effect.succeed(null) : error,
    }),
  );

export const locate = Effect.fn("WebDav.locate")(function* (pathname: string) {
  if (pathname !== "/dav" && !pathname.startsWith("/dav/"))
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "The destination must be on this drive.",
    });
  const decoded = yield* Effect.try({
    try: () =>
      decodeURIComponent(pathname.slice(4).replace(/^\//, "")).replace(
        /\/$/,
        "",
      ),
    catch: () =>
      new DriveRefusal({
        code: "BAD_REQUEST",
        message: "The WebDAV path contains invalid encoding.",
      }),
  });
  const drive = yield* Drive;
  return yield* drive.locate(decoded);
});

export const changed = Effect.fn("WebDav.changed")(function* (
  path: string,
  event: "rename" | "change",
) {
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish WebDAV file event", () =>
    publishFileEvent({ path, event, ts }),
  );
});
