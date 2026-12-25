import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import { FileListing, type ListedEntry } from "@nimbus/api/file-listing";
import { FileIconResolver } from "../../lib/file-icon-resolver";
import {
  FolderIcons,
  maxFolderIcons,
  maxResolvedEntries,
  type FolderIconsBody,
} from "../../lib/folder-icons";
import type { IconManifest } from "../../lib/icon-manifest";
import { IconRequestFailure } from "../contracts/appearance";

type Read<A> = Effect.Effect<A, DriveFailure>;
export class IconFiles extends Context.Service<
  IconFiles,
  {
    readonly directory: (userId: string, theme: string) => Read<string | null>;
    readonly served: (file: string) => boolean;
    readonly manifest: (directory: string) => Read<IconManifest | null>;
    readonly read: (directory: string, file: string) => Read<string>;
  }
>()("@nimbus/web/server/implementation/folder-icons/IconFiles") {}

const missing = (message: string) =>
  new IconRequestFailure({ status: 404, message });
const unavailable = "This icon set is not on the server.";
export const missingFile = "This icon theme file does not exist.";

export const directoryFor = Effect.fn("IconFiles.directoryFor")(function* (
  userId: string | undefined,
  theme: string,
  file?: string,
) {
  if (userId === undefined)
    return yield* new IconRequestFailure({
      status: 401,
      message: "Sign in to Nimbus to load icon themes.",
    });
  const files = yield* IconFiles;
  if (file !== undefined && !files.served(file))
    return yield* missing(missingFile);
  const directory = yield* files.directory(userId, theme);
  if (!directory)
    return yield* missing(file === undefined ? unavailable : missingFile);
  return directory;
});

function resolve(manifest: IconManifest, entries: readonly ListedEntry[]) {
  const dark = FileIconResolver.create(manifest, "dark");
  const light = manifest.light
    ? FileIconResolver.create(manifest, "light")
    : dark;
  const body: FolderIconsBody = { icons: {}, names: [], entries: {} };
  const indexes = new Map<string, number>();
  const indexIn = (
    resolver: FileIconResolver,
    entry: { type: string; name: string },
  ) => {
    const found =
      entry.type === "dir"
        ? resolver.folder(entry.name)
        : resolver.file(entry.name);
    const icon = found === null ? undefined : manifest.icons[found];
    if (icon === undefined) return -1;
    const known = indexes.get(icon);
    if (known !== undefined) return known;
    indexes.set(icon, body.names.length);
    return body.names.push(icon) - 1;
  };
  for (const entry of entries.slice(0, maxResolvedEntries))
    body.entries[FolderIcons.key(entry.type, entry.name)] = [
      indexIn(light, entry),
      indexIn(dark, entry),
    ];

  return body;
}

export const folderIcons = Effect.fn("IconFiles.folderIcons")(function* (
  userId: string | undefined,
  theme: string,
  list: Read<FileListing>,
) {
  const directory = yield* directoryFor(userId, theme);
  const files = yield* IconFiles;
  const manifest = yield* files.manifest(directory);
  if (!manifest) return yield* missing(unavailable);
  const listing = FileListing.decode(yield* list);
  if (!listing.ok)
    return yield* new IconRequestFailure({
      status: 500,
      message: listing.error.message,
    });
  const body = resolve(manifest, listing.entries);
  const icons = yield* Effect.forEach(
    body.names.slice(0, maxFolderIcons),
    (name) =>
      files
        .read(directory, name)
        .pipe(Effect.map((icon) => [name, icon] as const)),
    { concurrency: 16 },
  );
  for (const [name, icon] of icons) body.icons[name] = icon;
  return body;
});
