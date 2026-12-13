import * as Effect from "effect/Effect";
import { lookupAccess } from "@nimbus/api/access";
import {
  authorize,
  driveLayer,
  driveError,
  entry,
  DriveRefusal,
  DriveFailure,
  runDrive,
} from "@nimbus/api/drive-runtime";
import { McpScope } from "@nimbus/api/mcp-scope";
import { serveFileEffect, serveZipEffect } from "@/server/file-response";
import { httpDriveStore, httpError } from "@/server/http-files";
import { liveConnectionUserEffect } from "@/server/implementation/mcp-connections";
import {
  verifyDownloadLink,
  type DownloadLinkCheck,
} from "@/server/mcp/download-link";
import type { OAuthContext } from "@/server/mcp/oauth/context";
import { json } from "@/server/mcp/oauth/http";
import { runMcp } from "@/server/mcp/oauth/run";
import { withMcp } from "@/server/mcp/runtime";

type Link = Extract<DownloadLinkCheck, { kind: "valid" }>;

const refused = (status: number, description: string) =>
  json(
    { error: "download_refused", error_description: description },
    { status },
  );

const archiveAccess = Effect.fn("McpDownload.archiveAccess")(function* (
  oauth: OAuthContext,
  link: Link,
) {
  const live = yield* liveConnectionUserEffect(
    oauth.db,
    link.grantId,
    McpScope.read,
  ).pipe(
    Effect.mapError(
      ({ operation, cause }) => new DriveFailure({ operation, cause }),
    ),
  );
  if (live === null || live !== link.userId)
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "The connection that created this link was revoked or its account is disabled, so the download was stopped.",
    });
  return yield* lookupAccess(httpDriveStore, live);
});

const archiveReader = (oauth: OAuthContext, link: Link) => () =>
  runDrive(archiveAccess(oauth, link));

const serve = Effect.fn("McpDownload.serve")(function* (
  request: Request,
  oauth: OAuthContext,
  link: Link,
) {
  const access = yield* lookupAccess(httpDriveStore, link.userId);
  yield* authorize(access, link.path, "read");
  const item = yield* entry(link.path);
  return item.type === "dir"
    ? yield* serveZipEffect(
        link.path,
        archiveReader(oauth, link),
        request.method === "HEAD",
      )
    : yield* serveFileEffect(request, link.path, access);
});

const download = Effect.fn("McpDownload.get")(function* (
  oauth: OAuthContext,
  request: Request,
) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const link = verifyDownloadLink(oauth.secret, token, oauth.now());
  if (link.kind === "invalid")
    return refused(
      404,
      "This download link is not valid. Ask the AI client for a new one.",
    );
  if (link.kind === "expired")
    return refused(
      410,
      "This download link has expired. Ask the AI client for a new one.",
    );
  const userId = yield* liveConnectionUserEffect(
    oauth.db,
    link.grantId,
    McpScope.read,
  );
  if (userId === null || userId !== link.userId)
    return refused(
      403,
      "The connection that created this link was revoked or its account is disabled. Nothing was downloaded.",
    );
  return yield* serve(request, oauth, link).pipe(
    Effect.catch((error) => Effect.succeed(httpError(driveError(error)))),
  );
});
export const GET = (request: Request) =>
  withMcp("download", (oauth) =>
    runMcp(download(oauth, request).pipe(Effect.provide(driveLayer))),
  );
export const HEAD = GET;
