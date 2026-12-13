import * as Effect from "effect/Effect";
import { authorize, check, io, resolve } from "@nimbus/api/drive-runtime";
import { entryAtEffect } from "@nimbus/api/file-browser";
import { requireMutableEffect } from "@nimbus/api/file-operations";
import {
  lockFile,
  refreshLock,
  requireLockable,
  requireUnlocked,
  withMutation,
  type LockRequest,
  type MutationCredentials,
} from "@nimbus/api/file-mutations";
import {
  lockTimeout,
  parseLock,
  readXml,
  textResponse,
  xmlResponse,
} from "../webdav-http";
import { lockDiscovery } from "../webdav-properties";
import { authenticate } from "./webdav-auth";
import { changed, entryOrNull, WebDavFiles } from "./webdav-files";

export const acquire = Effect.fn("WebDav.acquire")(
  function* (
    request: Request,
    target: string,
    credentials: MutationCredentials,
    options: LockRequest,
  ) {
    yield* authorize(yield* authenticate(request, "recheck"), target, "write");
    const destination = yield* resolve(target);
    const current = yield* entryOrNull(target);
    const files = yield* WebDavFiles;
    yield* check("check lock compatibility", () =>
      requireLockable(target, credentials, options),
    );
    if (!current) {
      // external: LOCK creates an empty file for an unmapped URL (RFC 4918 section 7.3).
      yield* requireMutableEffect(target);
      yield* check("authorize lock creation", () =>
        requireUnlocked([target], credentials),
      );
      yield* files.claim(destination);
      yield* files.createEmpty(destination.absolute);
      yield* changed(destination.absolute, "rename");
    }
    const entry = current ?? (yield* entryAtEffect(target));
    const granted = yield* check("grant WebDAV lock", () =>
      lockFile(target, credentials, options),
    ).pipe(
      Effect.tapError(() =>
        current
          ? Effect.void
          : files
              .remove(destination.absolute)
              .pipe(Effect.andThen(changed(destination.absolute, "rename"))),
      ),
    );
    return xmlResponse(
      `<d:prop xmlns:d="DAV:">${lockDiscovery([granted], entry)}</d:prop>`,
      current ? 200 : 201,
      { "Lock-Token": `<${granted.token}>` },
    );
  },
  (grant, _, target, credentials) =>
    // external: A shared lock may coexist with another. Only file creation requires an unlocked path.
    withMutation([], credentials, grant, { within: [target] }),
);

export const lock = Effect.fn("WebDav.lock")(function* (
  request: Request,
  target: string,
  credentials: MutationCredentials,
) {
  const body = yield* io("read LOCK body", () => readXml(request));
  if (!body.ok) return body.response;
  const timeoutSeconds = lockTimeout(request.headers.get("timeout"));
  if (!body.value) {
    const refreshed = yield* check("refresh WebDAV lock", () =>
      refreshLock(target, credentials, timeoutSeconds),
    );
    if (!refreshed)
      return textResponse(
        412,
        "Send the lock token to refresh in an If header, for example If: (<opaquelocktoken:…>).",
      );
    const entry = yield* entryAtEffect(target);
    return xmlResponse(
      `<d:prop xmlns:d="DAV:">${lockDiscovery([refreshed], entry)}</d:prop>`,
      200,
    );
  }
  const info = parseLock(body.value, request);
  if (info instanceof Response) return info;
  return yield* acquire(request, target, credentials, {
    ...info,
    timeoutSeconds,
  });
});
