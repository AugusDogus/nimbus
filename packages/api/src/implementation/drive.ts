import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  DriveFailure,
  DriveRefusal,
  PathError,
  type FileEntry,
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

type DirectoryChild = Pick<FileEntry, "name" | "type"> & {
  readonly mtime: null;
  readonly size: null;
};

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
    readonly children: (
      absolute: string,
    ) => Effect.Effect<readonly DirectoryChild[], DriveFailure>;
  }
>()("@nimbus/api/implementation/drive") {}

export const symbolicLinkRefused =
  "This path goes through a symbolic link on the server. Symbolic links are never followed, so they cannot reach files outside the drive. Nothing was changed. To use what the link points to, ask a server administrator to replace it with the real file or folder, or to mount that folder inside the drive.";

// external: Authorize this path before `resolve` reads the disk, so a refusal says nothing about what is there.
export const locate = (requested: string) =>
  Drive.use((drive) => drive.locate(requested));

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

export const children = Effect.fn("Drive.children")(function* (
  target: SafePath,
  visible: (name: string) => boolean,
) {
  const drive = yield* Drive;
  const entries = yield* drive.children(target.absolute);
  return entries.filter(
    ({ name }) =>
      name.toLowerCase() !== ".nimbus" &&
      !/[\x00-\x1f\\]/.test(name) &&
      visible(name),
  );
});

export const detailed = Effect.fn("Drive.detailed")(function* (
  target: SafePath,
  visible: (name: string) => boolean,
) {
  const drive = yield* Drive;
  const files = yield* children(target, visible);
  const stats = yield* drive.statChildren(
    target.absolute,
    files.map(({ name }) => name),
  );
  const entries: StatedEntry[] = [];
  const prefix = target.relative ? `${target.relative}/` : "";
  for (const [index, { name }] of files.entries()) {
    const item = stats[index];
    if (item && (item.isDirectory() || item.isFile()))
      entries.push(stated(name, prefix + name, item));
  }
  return entries;
});

export const list = Effect.fn("Drive.list")(function* (
  requested: string,
  access: Pick<Access, "canBrowse">,
) {
  const target = yield* resolve(requested);
  const prefix = target.relative ? `${target.relative}/` : "";
  return yield* detailed(target, (name) => access.canBrowse(prefix + name));
});
