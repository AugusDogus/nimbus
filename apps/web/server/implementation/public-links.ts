import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { Access } from "@nimbus/api/access";
import {
  check,
  DriveRefusal,
  existing,
  io,
  type DriveFailure,
} from "@nimbus/api/drive-runtime";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { DriveStore, Share } from "@nimbus/api/drive-store";
import { entryAtEffect, readDirectoryEffect } from "@nimbus/api/file-browser";
import { FileRequest, reservationLifetimeMs } from "@nimbus/api/file-request";
import type { LinkTargets } from "@nimbus/api/link-targets";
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
import {
  archiveEntries,
  resolveArchiveRootsEffect,
  type ArchiveAccess,
} from "../routes/archive-entries";
import { ContentDisposition } from "../content-disposition";
import { zipStream } from "../zip-stream";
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

const discard = (response: Response) => {
  const body = response.body;
  if (!body) return Effect.void;
  return io("discard public response", () => body.cancel()).pipe(
    Effect.catch(({ cause }) =>
      Effect.logWarning(
        "Nimbus could not close a public response it withheld. The visitor received none of it.",
        cause,
      ),
    ),
  );
};

const confirmedOpen = Effect.fn("PublicLinks.confirmedOpen")(function* (
  token: string,
  within: string,
  response: Response,
) {
  if (yield* Links.stillOpens(token, within)) return response;
  yield* discard(response);
  return yield* missing();
});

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

const openItems = Effect.fn("PublicLinks.openItems")(function* (
  request: Request,
  share: Share,
  open: LinkTargets,
  access: Access,
  transfer: {
    download: boolean;
    bytes: boolean;
    claim: Effect.Effect<boolean, DriveFailure>;
    recheck: ArchiveAccess;
  },
) {
  const found = yield* Effect.forEach(open, (target) =>
    entryAtEffect(target).pipe(
      Effect.map((entry) =>
        access.can(target, "read") ? [{ target, entry }] : [],
      ),
      Effect.catchTags({
        DriveRefusal: (error) =>
          error.code === "NOT_FOUND" ? Effect.succeed([]) : error,
      }),
    ),
  ).pipe(Effect.map((lists) => lists.flat()));
  const current = yield* Links.openNow(share.token);
  const confirmed = found.filter(({ target }) => current.includes(target));
  if (confirmed.length === 0) return yield* missing();
  if (transfer.bytes) {
    if (share.mode === "view")
      return Transfer.refuse(
        403,
        "This link allows previews only. Ask the owner for a download link.",
      );
    const roots = yield* resolveArchiveRootsEffect(
      confirmed.map(({ target }) => target),
      access,
      SharedPaths.names(share.targets),
    );
    const response = yield* check(
      "start ZIP download",
      () =>
        new Response(
          zipStream(
            archiveEntries(roots, transfer.recheck),
            null,
            `${roots.length} shared items`,
          ),
          {
            headers: {
              "Content-Type": "application/zip",
              "Content-Disposition": ContentDisposition.header(
                "attachment",
                "Shared items.zip",
              ),
              "Cache-Control": "private, no-store",
            },
          },
        ),
    );
    return yield* Transfer.authorize(
      request,
      response,
      share,
      "",
      null,
      transfer.claim,
    );
  }
  const mtime = Math.max(...confirmed.map(({ entry }) => entry.mtime));
  return Response.json(
    {
      entry: { name: "Shared items", path: "", type: "dir", size: 0, mtime },
      entries: sorted(
        confirmed.map(({ target, entry }) => {
          const path = SharedPaths.visible(share, target, target);
          return { ...entry, name: path, path };
        }),
      ),
      expiresAt: share.expiresAt,
      mode: share.mode,
      book: null,
      items: true,
    },
    { headers: noStore },
  );
});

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
  if (scoped.place.kind === "items")
    return yield* openItems(request, share, open, scoped.access, {
      download,
      bytes,
      claim: io("claim public download", () => store.claimDownload(share.id)),
      recheck: recheck(child),
    });
  const relative = scoped.place.target.relative;
  const within = scoped.place.within;
  const entry = yield* entryAtEffect(relative);
  const confirm = (response: Response) =>
    confirmedOpen(token, within, response);
  if (bytes) {
    if (share.mode === "view" && (download || entry.type === "dir"))
      return Transfer.refuse(
        403,
        "This link allows previews only. Ask the owner for a download link.",
      );
    const response = yield* confirm(
      entry.type === "dir"
        ? yield* serveZipEffect(relative, recheck(child))
        : yield* serveFileEffect(
            request,
            relative,
            scoped.access,
            !download,
            SharePolicy.servedBody(request, share, relative),
            { etag: FileVersion.etag },
          ),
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
  return yield* confirm(
    Response.json(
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
    ),
  );
});
