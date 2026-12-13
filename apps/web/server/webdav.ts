import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- WebDAV needs native errno, exclusive creation and atime-preserving utimes.
import * as NodeFSP from "node:fs/promises";
import { lookupAccess } from "@nimbus/api/access";
import { anonymousActor, recordAudit } from "@nimbus/api/audit";
import { check, driveError, driveLayer, io } from "@nimbus/api/drive-runtime";
import { stageFileEffect } from "@nimbus/api/file-content";
import { isApiError, isFsError } from "@nimbus/api/safe-path";
import { CredentialAttempts } from "./credential-attempts";
import { serveFileEffect } from "./file-response";
import { httpDriveStore as store, httpError } from "./http-files";
import { handle } from "./implementation/webdav";
import { WebDavAuth } from "./implementation/webdav-auth";
import { makeFiles, WebDavFiles } from "./implementation/webdav-files";
import { textResponse } from "./webdav-http";
import type { WebDavThrottled } from "./contracts/webdav";

const auth = Layer.succeed(WebDavAuth, {
  attempts: CredentialAttempts.create("webdav-credentials", {
    limit: 20,
    windowMs: 10 * 60 * 1000,
  }),
  // external: Yielding to WebCrypto here fills the failed-login budget with concurrent valid requests.
  passwordOwner: (token) =>
    io("find WebDAV password", () =>
      store.findAppPassword(Bun.CryptoHasher.hash("sha256", token, "hex")),
    ).pipe(Effect.map((password) => password?.userId ?? null)),
  access: (id) => lookupAccess(store, id),
  auditFailure: (email) =>
    check("audit failed WebDAV sign-in", () =>
      recordAudit({
        action: "webdav.auth_failed",
        actor: anonymousActor(email),
      }),
    ),
});

const files = Layer.succeed(
  WebDavFiles,
  makeFiles(store, {
    serve: serveFileEffect,
    stage: stageFileEffect,
    mkdir: (path) => io("create WebDAV folder", () => NodeFSP.mkdir(path)),
    createEmpty: (path) =>
      io("create WebDAV lock file", () =>
        NodeFSP.writeFile(path, "", { flag: "wx" }),
      ),
    remove: (path) =>
      io("remove WebDAV lock file", () => NodeFSP.rm(path, { force: true })),
    setMtime: Effect.fn("WebDav.setMtime")(function* (
      path: string,
      mtime: Date,
    ) {
      const stats = yield* io("read WebDAV file times", () =>
        NodeFSP.lstat(path),
      );
      if (stats.isFile())
        yield* io("update WebDAV file times", () =>
          NodeFSP.utimes(path, stats.atime, mtime),
        );
    }),
  }),
);

const webDavLayer = Layer.mergeAll(auth, files, driveLayer);

function throttled({ retryAfterSeconds }: WebDavThrottled) {
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return new Response(
    `Too many failed WebDAV sign-ins from this address. Wait ${minutes === 1 ? "a minute" : `${minutes} minutes`}, then check the email and app password in your client.`,
    {
      status: 429,
      headers: { "Retry-After": String(retryAfterSeconds) },
    },
  );
}

const failure = Effect.fn("WebDav.failure")(function* (
  request: Request,
  error: unknown,
) {
  if (request.signal.aborted) return new Response(null, { status: 499 });
  if (isApiError(error, "UNAUTHORIZED"))
    return new Response("Use your email and a Nimbus app password.", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="Nimbus", charset="UTF-8"',
      },
    });
  if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR"))
    return textResponse(
      409,
      "The parent folder does not exist. Create it first.",
    );
  if (isFsError(error, "ENOSPC") || isFsError(error, "EDQUOT")) {
    yield* Effect.logWarning(
      "Nimbus WebDAV request failed: the disk is full.",
      error,
    );
    return textResponse(
      507,
      "The server's disk is full. Nothing was saved. Free some space, or ask a server administrator to add storage, then try again.",
    );
  }
  return httpError(error);
});

export const handleWebDAVEffect = Effect.fn("WebDav.respond")(
  (request: Request) =>
    handle(request).pipe(
      Effect.provide(webDavLayer),
      Effect.catchTags({
        WebDavThrottled: (error) => Effect.succeed(throttled(error)),
      }),
      Effect.catch((error) => failure(request, driveError(error))),
      Effect.catchDefect((defect) => failure(request, defect)),
    ),
);

export const handleWebDAV = (request: Request) =>
  Effect.runPromise(handleWebDAVEffect(request));
