import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  DriveFailure,
  DriveRefusal,
  PathError,
  type SafePath,
  type StatedEntry,
} from "../contracts/drive";
import { DriveRoot } from "../drive-root";
import type { Access } from "../access";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Descriptor identity and WebDAV metadata require the host stat structure.
import type * as NodeFS from "node:fs";

export const io = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new DriveFailure({ operation, cause }),
  });

export const check = <A>(operation: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new DriveFailure({ operation, cause }),
  });

export class Drive extends Context.Service<
  Drive,
  {
    readonly locate: (
      requested: string,
    ) => Effect.Effect<SafePath, PathError | DriveFailure>;
    readonly root: () => string;
    readonly join: (base: string, name: string) => string;
    readonly stat: (
      path: string,
    ) => Effect.Effect<NodeFS.Stats | null, DriveFailure>;
    readonly statChildren: (
      directory: string,
      names: readonly string[],
    ) => Effect.Effect<readonly (NodeFS.Stats | null)[], DriveFailure>;
    readonly names: (
      absolute: string,
    ) => Effect.Effect<readonly string[], DriveFailure>;
  }
>()("@nimbus/api/implementation/drive") {}

export const symbolicLinkRefused =
  "This path goes through a symbolic link on the server. Symbolic links are never followed, so they cannot reach files outside the drive. Nothing was changed. To use what the link points to, ask a server administrator to replace it with the real file or folder, or to mount that folder inside the drive.";

export const resolve = Effect.fn("Drive.resolve")(function* (
  requested: string,
) {
  const drive = yield* Drive;
  const target = yield* drive.locate(requested);
  let current = drive.root();
  for (const segment of target.relative ? target.relative.split("/") : []) {
    current = drive.join(current, segment);
    const stats = yield* drive.stat(current);
    if (!stats) break;
    if (stats.isSymbolicLink())
      return yield* new PathError({
        code: "FORBIDDEN",
        message: symbolicLinkRefused,
      });
  }
  return target;
});

export const missing = () =>
  new DriveRefusal({
    code: "NOT_FOUND",
    message: "This file or folder no longer exists. Refresh the drive.",
  });
export const special = () =>
  new DriveRefusal({
    code: "FORBIDDEN",
    message:
      "Pipes, sockets and device files cannot be accessed through Nimbus. Only regular files and folders can.",
  });

export const existing = Effect.fn("Drive.existing")(function* (
  requested: string,
) {
  const drive = yield* Drive;
  const target = yield* resolve(requested);
  const stats = yield* drive.stat(target.absolute);
  if (!stats) return yield* missing();
  if (!stats.isFile() && !stats.isDirectory()) return yield* special();
  return { ...target, stats };
});

function stated(name: string, path: string, stats: NodeFS.Stats): StatedEntry {
  return {
    name,
    path,
    type: stats.isDirectory() ? "dir" : "file",
    mtime: stats.mtimeMs,
    size: stats.isDirectory() ? 0 : stats.size,
    createdMs: stats.birthtimeMs || stats.mtimeMs,
  };
}

export const entry = Effect.fn("Drive.entry")(function* (requested: string) {
  const { relative, stats } = yield* existing(requested);
  return stated(DriveRoot.nameOf(relative), relative, stats);
});

export const list = Effect.fn("Drive.list")(function* (
  requested: string,
  access: Pick<Access, "canBrowse">,
) {
  const drive = yield* Drive;
  const target = yield* resolve(requested);
  const names = yield* drive.names(target.absolute);
  const relative = (name: string) =>
    target.relative ? `${target.relative}/${name}` : name;
  const visible = names.filter(
    (name) =>
      name.toLowerCase() !== ".nimbus" &&
      !/[\x00-\x1f\\]/.test(name) &&
      access.canBrowse(relative(name)),
  );
  const stats = yield* drive.statChildren(target.absolute, visible);
  const entries: StatedEntry[] = [];
  for (const [index, name] of visible.entries()) {
    const item = stats[index];
    if (item && (item.isDirectory() || item.isFile()))
      entries.push(stated(name, relative(name), item));
  }
  return entries;
});
