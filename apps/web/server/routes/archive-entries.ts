import * as Effect from "effect/Effect";
import {
  check,
  DriveRefusal,
  existing,
  resolve,
  runDrive,
} from "@nimbus/api/drive-runtime";
import path from "node:path";
import type { Access } from "@nimbus/api/access";
import { readDirectory } from "@nimbus/api/file-browser";
import { numberedName } from "@nimbus/api/numbered-name";
import { requireExisting } from "@nimbus/api/file-operations";
import { getDataRoot } from "@nimbus/api/data-root";
import { DriveRoot } from "@nimbus/api/drive-root";

/**
 * The access an archive is read with, as of now: it checks again that the session, link or
 * connection that started the download is still valid and returns the account's current
 * permissions, or throws once they are gone. A folder download can run for hours, also on a
 * server that is draining, so it keeps asking as it goes (see `recheckMs`).
 */
export type ArchiveAccess = () => Promise<Access>;

/**
 * How long an archive goes on with the access it last checked. Asking for every folder and file
 * looked the session and permissions up thousands of times a second for a folder of small
 * files, most of a download's CPU; a withdrawn permission or ended session now stops the
 * archive within a second instead, before any file opened after that.
 */
const recheckMs = 1_000;

/** `current`, asked again only once `recheckMs` has passed since it was last asked. */
function recheckedEvery(current: ArchiveAccess, now: () => number) {
  let last: { at: number; access: Promise<Access> } | null = null;
  return () => {
    const at = now();
    if (!last || at - last.at >= recheckMs) last = { at, access: current() };
    return last.access;
  };
}

/**
 * One member of a ZIP: a folder marker or a file read from disk. Names use `/` separators. A
 * file is listed long before the archive reaches and opens it, so `authorize` checks again
 * right before it is opened, and `confirm` once it is open, before any of it is read; each
 * throws once it may no longer be read.
 */
export type ArchiveEntry =
  | { type: "dir"; name: string; mtime: Date }
  | {
      type: "file";
      name: string;
      absolute: string;
      size: number;
      mtime: Date;
      authorize: () => Promise<void>;
      confirm: () => Promise<void>;
    };

/**
 * How an archive confirms each file it opened: "cached" with the access asked within the last
 * second, or "asked" again each time, as a link's must, since a path it held can leave it or be
 * taken by other content between the check before the open and the open.
 */
export type OpenedCheck = "cached" | "asked";

/** Throws unless `relative` may still be read, as of now. */
const authorizer = (current: ArchiveAccess, relative: string) => async () => {
  (await current()).require(relative, "read");
};

/** Validate the requested items up front so permission errors fail the request, not the stream. */
export const resolveArchiveRootsEffect = Effect.fn("Archive.resolveRoots")(
  function* (
    paths: readonly string[],
    access: Access,
    /** Each root's name in the archive, when its caller already named them all apart. */
    names?: ReadonlyMap<string, string>,
  ) {
    if (paths.length === 0)
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message: "Choose at least one file or folder to download.",
      });
    const used = new Set<string>();
    const roots: { relative: string; name: string; isDirectory: boolean }[] =
      [];
    for (const requested of new Set(paths)) {
      const target = yield* resolve(requested);
      yield* check("authorize archive root", () =>
        access.require(target.relative, "read"),
      );
      const item = yield* existing(target.relative);
      const isDirectory = item.stats.isDirectory();
      const base =
        names?.get(requested) ??
        (path.posix.basename(target.relative) || DriveRoot.label);
      // Items from different folders can share a name. Number them like the browser would.
      let name = base;
      for (let index = 1; used.has(name.toLowerCase()); index++)
        name = numberedName(base, index, !isDirectory);
      used.add(name.toLowerCase());
      roots.push({ relative: target.relative, name, isDirectory });
    }
    return roots;
  },
);

export const resolveArchiveRoots = (paths: readonly string[], access: Access) =>
  runDrive(resolveArchiveRootsEffect(paths, access));

/** The contents of one folder, with names relative to it, as a folder download lists them. */
export const folderRootEffect = Effect.fn("Archive.folderRoot")(function* (
  relative: string,
) {
  const item = yield* existing(relative);
  if (!item.stats.isDirectory())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose a folder for ZIP download.",
    });
  return [{ relative, name: "", isDirectory: true }];
});

export const folderRoot = (relative: string) =>
  runDrive(folderRootEffect(relative));

/**
 * Walk the requested items breadth first, yielding readable entries. A root
 * named "" contributes its contents at the top level. Removed entries are skipped. Access is
 * checked again before each folder is listed and each file is yielded, and each file checks it
 * once more when the archive opens it (`authorize`), each time against access asked for within
 * the last second (`now` is the clock, in milliseconds), and once it is open (`confirm`, see
 * `OpenedCheck`); once it is gone, the walk or the open throws, which ends the archive.
 */
export async function* archiveEntries(
  roots: readonly { relative: string; name: string; isDirectory: boolean }[],
  asked: ArchiveAccess,
  {
    now = () => performance.now(),
    opened = "cached",
  }: { now?: () => number; opened?: OpenedCheck } = {},
): AsyncGenerator<ArchiveEntry> {
  const current = recheckedEvery(asked, now);
  const confirming = opened === "asked" ? asked : current;
  const dataRoot = getDataRoot();
  for (const root of roots) {
    (await current()).require(root.relative, "read");
    const top = await requireExisting(root.relative);
    if (!root.isDirectory) {
      yield {
        type: "file",
        name: root.name,
        absolute: top.absolute,
        size: top.stats.size,
        mtime: top.stats.mtime,
        authorize: authorizer(current, root.relative),
        confirm: authorizer(confirming, root.relative),
      };
      continue;
    }
    const prefix = root.name ? `${root.name}/` : "";
    if (prefix) yield { type: "dir", name: prefix, mtime: top.stats.mtime };
    const pending = [root.relative];
    for (
      let directory = pending.shift();
      directory !== undefined;
      directory = pending.shift()
    ) {
      // Entries come from lstat inside a validated folder, so they are plain files and folders.
      const listing = await current();
      listing.require(directory, "read");
      for (const entry of await readDirectory(directory, listing)) {
        const access = await current();
        if (!access.can(entry.path, "read")) continue;
        const name = `${prefix}${root.relative ? entry.path.slice(root.relative.length + 1) : entry.path}`;
        if (entry.type === "dir") {
          yield { type: "dir", name: `${name}/`, mtime: new Date(entry.mtime) };
          pending.push(entry.path);
          continue;
        }
        yield {
          type: "file",
          name,
          absolute: path.join(dataRoot, entry.path),
          size: entry.size,
          mtime: new Date(entry.mtime),
          authorize: authorizer(current, entry.path),
          confirm: authorizer(confirming, entry.path),
        };
      }
    }
  }
}

/** `photos.zip` for one item, otherwise the shared parent folder's name, or `Nimbus download.zip`. */
export function archiveName(
  roots: readonly { relative: string; name: string }[],
) {
  const [first, ...rest] = roots;
  if (first && rest.length === 0) return `${first.name}.zip`;
  const parents = new Set(
    roots.map((root) => path.posix.dirname(root.relative)),
  );
  const [parent] = parents;
  return parents.size === 1 && parent && parent !== "."
    ? `${path.posix.basename(parent)}.zip`
    : "Nimbus download.zip";
}
