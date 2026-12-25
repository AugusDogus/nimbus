import * as Effect from "effect/Effect";
import type { Access } from "@nimbus/api/access";
import {
  authorize,
  check,
  Drive,
  DriveRefusal,
  existing,
  io,
} from "@nimbus/api/drive-runtime";
import { entryAtEffect, readDirectoryEffect } from "@nimbus/api/file-browser";
import {
  lockSnapshot,
  withMutation,
  type MutationCredentials,
} from "@nimbus/api/file-mutations";
import {
  optionalCapacity,
  readCapacity,
} from "@nimbus/api/filesystem-capacity";
import {
  microsoftMtime,
  readXml,
  textResponse,
  xmlResponse,
} from "../webdav-http";
import {
  parsePropertyUpdate,
  parsePropfind,
  planPropertyUpdate,
  propfindResponse,
  proppatchResponse,
  requestsQuota,
} from "../webdav-properties";
import { authenticate } from "./webdav-auth";
import { changed, WebDavFiles } from "./webdav-files";

export const propfind = Effect.fn("WebDav.propfind")(function* (
  request: Request,
  access: Access,
  target: string,
) {
  const depth = request.headers.get("depth") ?? "infinity";
  if (depth !== "0" && depth !== "1")
    return xmlResponse(
      '<d:error xmlns:d="DAV:"><d:propfind-finite-depth/></d:error>',
      403,
    );
  const body = yield* io("read PROPFIND body", () => readXml(request));
  if (!body.ok) return body.response;
  const parsed = parsePropfind(body.value);
  if (!parsed.ok) return textResponse(400, parsed.message);
  if (!access.canBrowse(target))
    return yield* new DriveRefusal({ code: "FORBIDDEN", message: "FORBIDDEN" });
  const entry = yield* entryAtEffect(target);
  const entries =
    entry.type === "dir" && depth === "1"
      ? [entry, ...(yield* readDirectoryEffect(target, access))]
      : [entry];
  const files = yield* WebDavFiles;
  const dead = yield* files.properties(entries.map((item) => item.path));
  const drive = yield* Drive;
  const capacity = requestsQuota(parsed.value)
    ? yield* readCapacity(drive.root()).pipe(optionalCapacity)
    : null;
  const responses = yield* check("render WebDAV properties", () => {
    const context = { locks: lockSnapshot(), capacity };
    return entries.map((item) =>
      propfindResponse(item, parsed.value, dead.get(item.path) ?? [], context),
    );
  });
  return xmlResponse(
    `<d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`,
  );
});

export const proppatch = Effect.fn("WebDav.proppatch")(function* (
  request: Request,
  target: string,
  credentials: MutationCredentials,
) {
  const body = yield* io("read PROPPATCH body", () => readXml(request));
  if (!body.ok) return body.response;
  const updates = parsePropertyUpdate(body.value);
  if (!updates.ok) return textResponse(400, updates.message);
  const apply = Effect.gen(function* () {
    yield* authorize(yield* authenticate(request, "recheck"), target, "write");
    const item = yield* existing(target);
    const type = item.stats.isDirectory() ? "dir" : "file";
    const plan = planPropertyUpdate(updates.value);
    if (plan.kind === "reject")
      return xmlResponse(proppatchResponse(target, type, plan.statuses));
    const files = yield* WebDavFiles;
    yield* files.patch(target, plan.set, plan.remove);
    // external: Windows Explorer sets this property after an upload to preserve file times.
    const modified = updates.value.findLast(
      (update) =>
        update.name.namespace === "urn:schemas-microsoft-com:" &&
        update.name.local === "Win32LastModifiedTime",
    );
    const mtime =
      modified?.kind === "set" ? microsoftMtime(modified.text) : null;
    if (mtime) {
      yield* files.setMtime(item.absolute, mtime);
      yield* changed(item.absolute, "change");
    }
    return xmlResponse(
      proppatchResponse(
        target,
        type,
        plan.names.map((name) => ({ name, status: 200 })),
      ),
    );
  });
  return yield* withMutation([target], credentials, apply);
});
