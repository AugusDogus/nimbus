import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { check, DriveRefusal, existing, io } from "@nimbus/api/drive-runtime";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { DriveStore } from "@nimbus/api/drive-store";
import { entryAtEffect, readDirectoryEffect } from "@nimbus/api/file-browser";
import { FileRequest, reservationLifetimeMs } from "@nimbus/api/file-request";
import {
  FileRequestPasswordAttempts,
  fileRequestCookies,
  isFileRequestUnlocked,
  Uploader,
} from "../file-request-access";
import {
  serveFileEffect,
  servedVersion,
  serveZipEffect,
} from "../file-response";
import {
  SharePasswordAttempts,
  isShareUnlocked,
  shareCookies,
} from "../public-share";
import type { ArchiveAccess } from "../routes/archive-entries";
import { FileKind } from "@/lib/file-kind";
import { FileDetailsEffects } from "../file-details";
import { FileVersion } from "../file-version";
import { MediaCache } from "../media-cache";
import { SharePolicy } from "../share-policy";
import { archiveAccessEffect, sharedTargetEffect } from "../shared-target";
import { unlock } from "./link-password";
import * as Links from "./links";
import * as Transfer from "./public-transfer";
import { SharedPaths } from "../shared-paths";

const missing = () =>
  new DriveRefusal({
    code: "NOT_FOUND",
    message: "This file or folder no longer exists. Refresh the drive.",
  });

const noStore = { "Cache-Control": "no-store" };

const bookFacts = Effect.fn("PublicLinks.bookFacts")(function* (
  relative: string,
) {
  const target = yield* existing(relative);
  const read = yield* FileDetailsEffects.versioned(
    target.relative,
    target.absolute,
    MediaCache.current(),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `Nimbus could not read the title and author of the shared book "${relative}". Its page shows the file name instead.`,
        error.cause,
      ).pipe(Effect.as(null)),
    ),
  );
  const details = read?.details;
  if (read && details?.kind === "book")
    return {
      title: details.title,
      author: details.author,
      cover: details.cover,
      protection: details.protection,
      version: read.etag,
    };
  const kind = FileKind.of(relative);
  const unreadProtection =
    kind.type === "book" && kind.format === "epub" ? "none" : "unknown";
  return {
    title: null,
    author: null,
    cover: false,
    protection: unreadProtection,
    version: null,
  };
});
const locked = (headers: HeadersInit) =>
  Response.json({ passwordRequired: true }, { status: 401, headers });

export const requestDetails = Effect.fn("PublicLinks.requestDetails")(
  function* (incoming: Request, token: string, store: DriveStore) {
    const { request } = yield* Links.upload({ token });
    const headers = new Headers(noStore);
    const cookies = yield* check("issue uploader identity", () =>
      Uploader.issue(incoming),
    );
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    if (
      !(yield* check("check upload link password", () =>
        isFileRequestUnlocked(request, incoming),
      ))
    )
      return locked(headers);
    const activeSince =
      (yield* Clock.currentTimeMillis) - reservationLifetimeMs;
    const used = yield* io("read upload link usage", () =>
      store.fileRequests.usage(request.id, activeSince),
    );
    return Response.json(
      {
        folder: DriveRoot.nameOf(request.path),
        note: request.note,
        expiresAt: request.expiresAt,
        maxFileBytes: FileRequest.maxUploadBytes(request, used),
        remainingFiles:
          request.maxFiles === null
            ? null
            : Math.max(0, request.maxFiles - used.files),
      },
      { headers },
    );
  },
);

export const unlockRequest = Effect.fn("PublicLinks.unlockRequest")(function* (
  incoming: Request,
  token: string,
) {
  const { request } = yield* Links.upload({ token });
  return yield* unlock(
    "request",
    incoming,
    request,
    FileRequestPasswordAttempts,
    fileRequestCookies,
  );
});

export const unlockShare = Effect.fn("PublicLinks.unlockShare")(function* (
  incoming: Request,
  token: string,
) {
  const { share } = yield* Links.download(token, "refuse");
  return yield* unlock(
    "share",
    incoming,
    share,
    SharePasswordAttempts,
    shareCookies,
  );
});

export const archiveAccess = Effect.fn("PublicLinks.archiveAccess")(function* (
  request: Request,
  token: string,
  child: string,
) {
  const { share, access, open } = yield* Links.download(token, "allow");
  const unlocked = yield* check("check archive password", () =>
    isShareUnlocked(share, request),
  );
  return yield* archiveAccessEffect(share, open, access, unlocked, child);
});

const sorted = <A extends { type: string; name: string }>(entries: A[]) =>
  entries.sort(
    (a, b) =>
      Number(b.type === "dir") - Number(a.type === "dir") ||
      a.name.localeCompare(b.name),
  );

export const open = Effect.fn("PublicLinks.open")(function* (
  request: Request,
  token: string,
  store: DriveStore,
  recheck: (child: string) => ArchiveAccess,
) {
  const search = new URL(request.url).searchParams;
  const download = search.get("download") === "1";
  const bytes = download || search.get("preview") === "1";
  const { share, access, open } = yield* Links.download(
    token,
    bytes ? "allow" : "refuse",
  );
  if (
    !(yield* check("check share password", () =>
      isShareUnlocked(share, request),
    ))
  )
    return locked(noStore);
  const child = search.get("path") ?? "";
  const scoped = yield* sharedTargetEffect(share, open, access, child);
  if (scoped.place.kind === "items") return yield* missing();
  const relative = scoped.place.target.relative;
  const within = scoped.place.within;
  const entry = yield* entryAtEffect(relative);
  if (bytes) {
    if (share.mode === "view" && (download || entry.type === "dir"))
      return Transfer.refuse(
        403,
        "This link allows previews only. Ask the owner for a download link.",
      );
    const response =
      entry.type === "dir"
        ? yield* serveZipEffect(relative, recheck(child))
        : yield* serveFileEffect(
            request,
            relative,
            scoped.access,
            !download,
            SharePolicy.servedBody(request, share, relative),
            { etag: FileVersion.etag },
          );
    return yield* Transfer.authorize(
      request,
      response,
      share,
      relative,
      servedVersion(response),
      io("claim public download", () => store.claimDownload(share.id)),
    );
  }
  const entries =
    entry.type === "dir"
      ? sorted(yield* readDirectoryEffect(entry.path, scoped.access))
      : [];
  const book =
    entry.type === "file" && FileKind.of(entry.name).type === "book"
      ? yield* bookFacts(relative)
      : null;
  const publicPath = (requested: string) =>
    SharedPaths.visible(share, within, requested);
  return Response.json(
    {
      entry: { ...entry, path: publicPath(entry.path) },
      entries: entries.map((item) => ({
        ...item,
        path: publicPath(item.path),
      })),
      expiresAt: share.expiresAt,
      mode: share.mode,
      book,
    },
    { headers: noStore },
  );
});
