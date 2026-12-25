import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { Access } from "@nimbus/api/access";
import {
  authorize,
  Drive,
  driveError,
  io,
  resolve,
} from "@nimbus/api/drive-runtime";
import { fileTag } from "@nimbus/api/file-content";
import {
  isFileLocked,
  withMutation,
  type MutationCredentials,
} from "@nimbus/api/file-mutations";
import {
  requireMutableEffect,
  transferError,
} from "@nimbus/api/file-operations";
import { isApiError, isFsError } from "@nimbus/api/safe-path";
import { RequestBody } from "../request-body";
import {
  hasQueryOrFragment,
  requestedMtime,
  textResponse,
} from "../webdav-http";
import { authenticate } from "./webdav-auth";
import { changed, locate, WebDavFiles } from "./webdav-files";
import { lock } from "./webdav-locks";
import { proppatch } from "./webdav-properties";

function matchesETag(header: string, tag: string) {
  return (
    header === "*" || header.split(",").some((value) => value.trim() === tag)
  );
}

const written = (created: boolean, mtime: Date | null) =>
  new Response(null, {
    status: created ? 201 : 204,
    headers: mtime ? { "X-OC-Mtime": "accepted" } : undefined,
  });

const putFile = Effect.fn("WebDav.putFile")(function* (
  request: Request,
  target: string,
  credentials: MutationCredentials,
) {
  // external: Storing a fragment as the whole file would lose the rest (RFC 9110 section 14.5).
  if (request.headers.has("content-range"))
    return textResponse(
      400,
      "This server does not support partial uploads with Content-Range. Nothing was changed. Send the whole file.",
    );
  const files = yield* WebDavFiles;
  const drive = yield* Drive;
  const mtime = requestedMtime(request);
  const noneMatch = request.headers.get("if-none-match");
  const match = request.headers.get("if-match");
  const outcome = yield* Effect.acquireUseRelease(
    files.stage(request.body, drive.join(drive.root(), target)),
    (staged) =>
      Effect.gen(function* () {
        if (mtime) yield* files.setMtime(staged.path, mtime);
        return yield* files.commit(
          credentials,
          () => authenticate(request, "recheck"),
          target,
          staged,
          (current) =>
            !(
              (noneMatch &&
                current &&
                matchesETag(noneMatch, fileTag(current))) ||
              (match && (!current || !matchesETag(match, fileTag(current))))
            ),
        );
      }),
    (staged) => io("discard WebDAV upload", staged.discard),
  );
  if (outcome.kind === "precondition_failed")
    return new Response(null, { status: 412 });
  if (outcome.kind === "is_directory")
    return textResponse(
      405,
      "This path is a folder. PUT can only write files.",
    );
  if (outcome.kind === "missing_parent")
    return textResponse(
      409,
      "The parent folder does not exist. Create it first.",
    );
  return written(outcome.kind === "created", mtime);
});

const transfer = Effect.fn("WebDav.transfer")(function* (
  request: Request,
  method: "MOVE" | "COPY",
  url: URL,
  access: Access,
  target: string,
  credentials: MutationCredentials,
) {
  const destinationHeader = request.headers.get("destination");
  if (!destinationHeader)
    return textResponse(400, "A Destination header is required.");
  if (hasQueryOrFragment(destinationHeader))
    return textResponse(
      400,
      "The Destination header cannot contain ? or #. Nothing was changed. Percent-encode them in file names as %3F and %23.",
    );
  const destinationUrl = URL.parse(destinationHeader, request.url);
  if (!destinationUrl)
    return textResponse(
      400,
      "The Destination header must contain a valid drive URL.",
    );
  if (destinationUrl.origin !== url.origin)
    return textResponse(502, "The destination must be on this drive.");
  const named = yield* locate(destinationUrl.pathname);
  yield* requireMutableEffect(named.relative);
  yield* authorize(access, named.relative, "write");
  const destination = yield* resolve(named.relative);
  const overwrite = (request.headers.get("overwrite") ?? "T")
    .trim()
    .toUpperCase();
  if (overwrite !== "T" && overwrite !== "F")
    return textResponse(400, "Overwrite must be T or F.");
  const depth = (request.headers.get("depth") ?? "infinity")
    .trim()
    .toLowerCase();
  if (depth !== "infinity" && (method === "MOVE" || depth !== "0"))
    return textResponse(
      400,
      `${method} supports Depth: infinity${method === "COPY" ? " or 0" : ""}.`,
    );
  const options = {
    lockTokens: credentials.lockTokens,
    existing: overwrite === "T" ? ("replace" as const) : ("refuse" as const),
  };
  const files = yield* WebDavFiles;
  const result =
    method === "COPY"
      ? yield* Effect.result(
          files.copy(access, target, destination.relative, {
            ...options,
            depth: depth === "0" ? "0" : "infinity",
          }),
        )
      : yield* Effect.result(
          files.move(access, target, destination.relative, options),
        );
  if (Result.isFailure(result)) {
    const failure = transferError(result.failure);
    const error = driveError(failure);
    if (isApiError(error, "CONFLICT") && !isFileLocked(error))
      return new Response(null, { status: 412 });
    if (isApiError(error, "BAD_REQUEST"))
      return new Response(null, { status: 403 });
    return yield* failure;
  }
  const mtime = requestedMtime(request);
  if (mtime) yield* files.setMtime(destination.absolute, mtime);
  return written(!result.success.replaced, mtime);
});

const createFolder = Effect.fn("WebDav.createFolder")(function* (
  request: Request,
  target: string,
) {
  yield* authorize(yield* authenticate(request, "recheck"), target, "write");
  const files = yield* WebDavFiles;
  const destination = yield* resolve(target);
  const taken = () =>
    textResponse(405, "An item with this name already exists.");
  const claim = yield* files.claim(destination);
  if (claim.kind === "occupied") return taken();
  const created = yield* files.mkdir(destination.absolute).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => isFsError(error.cause, "EEXIST"),
      () => Effect.succeed(false),
    ),
  );
  if (!created) return taken();
  yield* changed(destination.absolute, "rename");
  return new Response(null, { status: 201 });
});

export const mutation = Effect.fn("WebDav.mutation")(function* (
  request: Request,
  url: URL,
  access: Access,
  target: string,
  credentials: MutationCredentials,
) {
  const method = request.method;
  if (method === "LOCK") return yield* lock(request, target, credentials);
  if (method === "PROPPATCH")
    return yield* proppatch(request, target, credentials);
  if (method === "COPY")
    return yield* transfer(request, method, url, access, target, credentials);
  yield* requireMutableEffect(target);
  if (method === "DELETE") {
    const files = yield* WebDavFiles;
    yield* files
      .trash(access, target, credentials.lockTokens)
      .pipe(Effect.mapError(transferError));
    return new Response(null, { status: 204 });
  }
  if (method === "MKCOL") {
    const body = yield* io("read MKCOL body", () =>
      RequestBody.read(request, 0),
    );
    if (body.kind === "too_large")
      return textResponse(415, "MKCOL does not accept a request body.");
    return yield* withMutation(
      [target],
      credentials,
      createFolder(request, target),
    );
  }
  if (method === "PUT") return yield* putFile(request, target, credentials);
  if (method === "MOVE")
    return yield* transfer(request, method, url, access, target, credentials);
  return new Response(null, { status: 405 });
});
