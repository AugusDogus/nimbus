import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { TRPCError } from "@trpc/server";
import type { Access } from "@nimbus/api/access";
import {
  authorize,
  check,
  Drive,
  driveError,
  DriveFailure,
  DriveRefusal,
  resolve,
} from "@nimbus/api/drive-runtime";
import { entryAtEffect } from "@nimbus/api/file-browser";
import { fileTag } from "@nimbus/api/file-content";
import {
  locksCovering,
  unlockFile,
  withMutationPreconditionEffect,
} from "@nimbus/api/file-mutations";
import {
  allowedMethods,
  entityTagsHold,
  hasQueryOrFragment,
  textResponse,
} from "../webdav-http";
import {
  evaluateIfHeader,
  parseIfHeader,
  submittedLockTokens,
  type IfHeader,
} from "../webdav-if";
import { authenticate } from "./webdav-auth";
import { entryOrNull, locate, WebDavFiles } from "./webdav-files";
import { mutation } from "./webdav-mutations";
import { propfind } from "./webdav-properties";

export const ifHeaderHolds = Effect.fn("WebDav.ifHeaderHolds")(
  (
    lists: IfHeader,
    requestUrl: URL,
    target: string,
    access: Pick<Access, "canBrowse">,
  ) =>
    evaluateIfHeader(lists, (resource) =>
      Effect.gen(function* () {
        let relative = target;
        if (resource !== null) {
          const url = URL.parse(resource, requestUrl);
          if (!url || url.origin !== requestUrl.origin) return null;
          const named = yield* Effect.result(locate(url.pathname));
          if (Result.isFailure(named)) return null;
          relative = named.success.relative;
        }
        // external: Treat a hidden resource as absent before inspecting any path component.
        if (!access.canBrowse(relative)) return { etag: null, lockTokens: [] };
        if (resource !== null && !(yield* Effect.isSuccess(resolve(relative))))
          return null;
        const entry = yield* entryOrNull(relative);
        const locks = yield* check("list WebDAV locks", () =>
          locksCovering(relative),
        );
        return {
          etag: entry ? fileTag(entry) : null,
          lockTokens: locks.map((lock) => lock.token),
        };
      }),
    ),
);

const entityTagMethods = ["DELETE", "MOVE", "COPY", "PROPPATCH"];

const read = Effect.fn("WebDav.read")(function* (
  request: Request,
  target: string,
  access: Access,
) {
  const entry = yield* entryAtEffect(target);
  if (entry.type === "file") {
    const files = yield* WebDavFiles;
    return yield* files.serve(request, target, access);
  }
  return textResponse(
    200,
    "This is a Nimbus folder. Open it in a WebDAV client or in the Nimbus web interface.",
  );
});

export const handle = Effect.fn("WebDav.handle")(function* (request: Request) {
  const access = yield* authenticate(request, "sign-in");
  const url = new URL(request.url);
  const { relative: target } = yield* locate(url.pathname);
  const method = request.method;
  if (!allowedMethods.includes(method))
    return new Response(null, {
      status: 405,
      headers: { Allow: allowedMethods.join(", ") },
    });
  if (method === "OPTIONS")
    return new Response(null, {
      status: 200,
      headers: {
        DAV: "1, 2",
        Allow: allowedMethods.join(", "),
        "MS-Author-Via": "DAV",
        "Content-Length": "0",
      },
    });
  if (!access.canBrowse(target))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "You do not have access to this item. Nothing was changed. Ask its owner to share it with you.",
    });
  yield* resolve(target);
  if (method === "GET" || method === "HEAD")
    return yield* read(request, target, access);
  if (method === "PROPFIND") return yield* propfind(request, access, target);
  const conditions = parseIfHeader(request.headers.get("if"));
  if (!conditions.ok) return textResponse(400, conditions.error.message);
  if (
    conditions.value.some(
      (list) => list.resource !== null && hasQueryOrFragment(list.resource),
    )
  )
    return textResponse(
      400,
      "Resources in the If header cannot contain ? or #. Nothing was changed. Percent-encode them in file names as %3F and %23.",
    );
  if (method === "UNLOCK") {
    yield* check("release WebDAV lock", () =>
      unlockFile(
        target,
        access.user.id,
        request.headers.get("lock-token") ?? "",
      ),
    );
    return new Response(null, { status: 204 });
  }
  yield* authorize(access, target, method === "COPY" ? "read" : "write");
  const change = mutation(request, url, access, target, {
    userId: access.user.id,
    lockTokens: submittedLockTokens(conditions.value),
  });
  const checksEntityTags =
    entityTagMethods.includes(method) &&
    (request.headers.has("if-match") || request.headers.has("if-none-match"));
  if (!conditions.value.length && !checksEntityTags) return yield* change;
  const holds = Effect.gen(function* () {
    if (!(yield* ifHeaderHolds(conditions.value, url, target, access)))
      return false;
    if (!checksEntityTags) return true;
    const entry = yield* entryOrNull(target);
    // external: A missing item answers 404 whatever the conditions (RFC 9110 section 13.2.1).
    return entry === null || entityTagsHold(request, fileTag(entry));
  });
  if (!(yield* holds))
    return textResponse(
      412,
      "A condition in the If, If-Match or If-None-Match header does not hold. The item was not changed.",
    );
  // external: Request conditions must still hold when the mutation acquires its paths.
  const drive = yield* Drive;
  const verify = holds.pipe(
    Effect.provideService(Drive, drive),
    Effect.mapError(
      (error) =>
        new DriveFailure({
          operation: "verify WebDAV precondition",
          cause: driveError(error),
        }),
    ),
    Effect.flatMap((valid) =>
      valid
        ? Effect.void
        : new DriveFailure({
            operation: "verify WebDAV precondition",
            cause: new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "A condition in the If, If-Match or If-None-Match header no longer holds because another change landed first. The item was not changed.",
            }),
          }),
    ),
  );
  return yield* withMutationPreconditionEffect(verify, change);
});
