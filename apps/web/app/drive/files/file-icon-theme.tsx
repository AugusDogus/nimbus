// Loaded after file pages start: everything that decides and draws an entry's icon. The page's
// own code carries only the slot it fills (file-icons.tsx).
import { useSyncExternalStore } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { read, subscribe, systemScheme } from "@/lib/color-scheme";
import { FileIconResolver } from "@/lib/file-icon-resolver";
import { IconChoice } from "@/lib/icon-choice";
import { IconManifest } from "@/lib/icon-manifest";
import { iconChoiceQuery } from "@/lib/icon-choice-query";
import { queryClient } from "@/lib/trpc";
import {
  FolderIcons,
  folderIconsUrl,
  type EntryIcons,
} from "@/lib/folder-icons";
import { readInlineJson } from "@/lib/inline-json";
import { bootstrapElementId } from "@/client/bootstrap";
import { entryGeometry } from "./entry-layout";
import { sortEntries } from "./entry-sort";
import type { FileEntry } from "./types";
import type { EntryIconProps } from "./file-icons";
import { NimbusIcon } from "./nimbus-icon";

const resolvedScheme = (): "light" | "dark" => {
  const scheme = read();
  return scheme === "system" ? systemScheme() : scheme;
};

/** The scheme on screen, `system` resolved: themes may draw other icons in light mode. */
const useResolvedColorScheme = () =>
  useSyncExternalStore(subscribe, resolvedScheme, () => "light" as const);

/** A manifest never changes under its URL, so it is fetched once per page. */
const manifestQuery = (url: string | null) =>
  queryOptions<IconManifest>({
    queryKey: ["icon-manifest", url],
    enabled: url !== null,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: 1,
    queryFn: async ({ signal }) => {
      if (url === null) throw new Error("No icon theme manifest to load.");
      const response = await fetch(url, { signal, credentials: "same-origin" });
      if (!response.ok)
        throw new Error(
          `The icon theme manifest failed to load (HTTP ${response.status}).`,
        );
      const manifest = IconManifest.parse(await response.json());
      if (!manifest)
        throw new Error("The icon theme manifest is not one Nimbus can read.");
      return manifest;
    },
  });

/**
 * Resolvers by manifest and scheme, shared by every entry on the page, so each name is looked up
 * once however many rows show it.
 */
const resolvers = new WeakMap<
  IconManifest,
  Partial<Record<"light" | "dark", FileIconResolver>>
>();
function resolverFor(manifest: IconManifest, scheme: "light" | "dark") {
  let known = resolvers.get(manifest);
  if (!known) {
    known = {};
    resolvers.set(manifest, known);
  }
  return (known[scheme] ??= FileIconResolver.create(manifest, scheme));
}

/** The set the server sent with this page, kept for the next load too. */
function sentWithPage(): IconChoice | undefined {
  const value = readInlineJson(bootstrapElementId);
  const sent =
    typeof value === "object" && value !== null
      ? IconChoice.parse(Reflect.get(value, "icons"))
      : null;
  if (sent) IconChoice.cache(sent);
  return sent ?? undefined;
}

/** The theme icon's URL for an entry, or null when Nimbus's own icon stands in. */
function themeIcon(
  url: string,
  manifest: IconManifest,
  scheme: "light" | "dark",
  type: string,
  name: string,
): string | null {
  const resolver = resolverFor(manifest, scheme);
  const index = type === "dir" ? resolver.folder(name) : resolver.file(name);
  const icon = index === null ? undefined : manifest.icons[index];
  return icon === undefined
    ? null
    : `${url.slice(0, url.lastIndexOf("/") + 1)}${icon}`;
}

const accountChoice = {
  ...iconChoiceQuery,
  initialData: sentWithPage,
  placeholderData: () => IconChoice.cached() ?? undefined,
};

/** Icons decoded for this page, kept so the browser keeps their decoded pictures too. */
const decoded = new Map<string, Promise<void>>();
/**
 * Pictures that came in a folder's icons response, as blob URLs by icon URL. Rows draw these:
 * the browser decoded them already, so they paint with the row.
 */
const pictures = new Map<string, string>();
/** Icons decoded ahead for one listing, at most; rows further down rarely use more. */
const maxIcons = 150;
/**
 * How many entries the window can show at once, in list or grid view: the listing waits for
 * their icons. Icons of the entries after them decode next, without holding the listing.
 */
function firstScreen() {
  const { list, grid } = entryGeometry;
  // reach: how many icons to decode ahead, an upper bound on what fits; no control depends on it
  const { innerWidth: width, innerHeight: height } = window;
  const rows = (track: number) => Math.ceil(height / track) + 1;
  const columns = Math.max(
    1,
    Math.floor((width + grid.gap) / (grid.minWidth + grid.gap)),
  );
  return Math.max(
    rows(list.height + list.gap),
    columns * rows(grid.minWidth * grid.aspect + grid.gap),
  );
}

/**
 * What entries resolved to in the folders' icons responses, by set manifest URL then entry key
 * (see `FolderIcons.key`): rows draw from these until the set's manifest has loaded.
 */
const resolved = new Map<string, Map<string, EntryIcons>>();

/**
 * The icon URL `resolved` holds for an entry: null where Nimbus's own icon stands in, undefined
 * when no folder's icons named it.
 */
function resolvedIcon(
  url: string,
  scheme: "light" | "dark",
  type: string,
  name: string,
): string | null | undefined {
  const icons = resolved.get(url)?.get(FolderIcons.key(type, name));
  if (icons === undefined) return undefined;
  const icon = icons[scheme];
  return icon === null
    ? null
    : `${url.slice(0, url.lastIndexOf("/") + 1)}${icon}`;
}

/** Fetches a folder's icons in one response, for icons not loaded yet. */
async function loadFolderIcons(manifestUrl: string, folder: string) {
  const response = await fetch(folderIconsUrl(manifestUrl, folder), {
    credentials: "same-origin",
  });
  if (!response.ok) return;
  const base = manifestUrl.slice(0, manifestUrl.lastIndexOf("/") + 1);
  const icons = FolderIcons.parse(await response.json());
  for (const [name, blob] of icons.pictures) {
    const url = `${base}${name}`;
    if (!pictures.has(url)) pictures.set(url, URL.createObjectURL(blob));
  }
  const known = resolved.get(manifestUrl) ?? new Map<string, EntryIcons>();
  for (const [entry, icon] of icons.entries) known.set(entry, icon);
  resolved.set(manifestUrl, known);
}

/** At most this long a listing waits for its icons; past it, rows show and icons follow. */
const maxWaitMs = 4000;

/**
 * Loads the account's set and decodes the icons `entries` use, so rows that show them paint
 * their final icon in their first frame. Sorted in the page's `order`, it waits for the first
 * screen's icons and starts the rest. The icons `folder` needs come in one response (which the
 * page preloads for its first folder) rather than one request each. It waits at most
 * `maxWaitMs`. See `prepareEntryIcons` in file-icons.tsx.
 */
export function prepareEntries(
  entries: readonly FileEntry[],
  folder: string,
  order: Parameters<typeof sortEntries>[1] | undefined,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    prepare(order ? sortEntries(entries, order) : entries, folder),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxWaitMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function prepare(
  entries: readonly { type: string; name: string }[],
  folder?: string,
): Promise<void> {
  const choice = await queryClient.ensureQueryData(accountChoice);
  const url = choice.manifest;
  if (url === null) return;
  const scheme = resolvedScheme();
  const shown = firstScreen();
  const query = manifestQuery(url);
  let manifest = queryClient.getQueryData(query.queryKey);
  // Before the set's manifest has loaded, a folder's own icons response says what its entries
  // resolve to: the rows show without waiting for the manifest, which loads after it.
  if (manifest === undefined && folder !== undefined)
    await loadFolderIcons(url, folder).catch(() => {
      // Rows then wait for the manifest, and each picture loads on its own.
    });
  const iconOf = (entry: { type: string; name: string }) =>
    manifest === undefined
      ? resolvedIcon(url, scheme, entry.type, entry.name)
      : themeIcon(url, manifest, scheme, entry.type, entry.name);
  const loading =
    manifest === undefined ? queryClient.ensureQueryData(query) : null;
  if (
    loading !== null &&
    entries.slice(0, shown).some((entry) => iconOf(entry) === undefined)
  )
    manifest = await loading;
  else
    void loading?.catch(() => {
      // Entries draw Nimbus's own icons until it loads; the next listing tries again.
    });
  const urls = new Set<string>();
  const first = new Set<string>();
  for (const [position, entry] of entries.entries()) {
    const icon = iconOf(entry);
    if (icon !== null && icon !== undefined) {
      urls.add(icon);
      if (position < shown) first.add(icon);
    }
    if (urls.size >= maxIcons) break;
  }
  if (
    folder !== undefined &&
    [...urls].some((icon) => !decoded.has(icon) && !pictures.has(icon))
  )
    await loadFolderIcons(url, folder).catch(() => {
      // Each picture then loads on its own.
    });
  const awaited: Promise<void>[] = [];
  for (const url of urls) {
    let done = decoded.get(url);
    if (!done) {
      const image = new Image();
      image.src = pictures.get(url) ?? url;
      // A picture that fails draws as the browser draws a broken image; it does not hold the
      // listing back.
      done = image.decode().catch(() => undefined);
      decoded.set(url, done);
    }
    if (first.has(url)) awaited.push(done);
  }
  await Promise.all(awaited);
}

/**
 * An entry's icon: its theme's own icon where the theme has a specific one, otherwise Nimbus's.
 * Theme icons are `<img>` elements, never inline markup from the theme, and decorative: the
 * entry's name labels it. Listings wait for `prepareEntries`, so in a row the set, the manifest
 * and the picture are all ready when it first renders; settings previews draw nothing until
 * their set loads rather than an icon that is about to change.
 */
export function EntryIcon({ type, name, className, manifest }: EntryIconProps) {
  const choice = useQuery({
    ...accountChoice,
    enabled: manifest === undefined,
  });
  const url = manifest === undefined ? choice.data?.manifest : manifest;
  const loaded = useQuery(manifestQuery(url ?? null));
  const scheme = useResolvedColorScheme();
  // Until the manifest loads, what the folder's icons response said; nothing where it said none.
  const icon =
    url === undefined
      ? undefined
      : url === null || loaded.isError
        ? null
        : loaded.data
          ? themeIcon(url, loaded.data, scheme, type, name)
          : resolvedIcon(url, scheme, type, name);
  if (icon === undefined) return <span aria-hidden className={className} />;
  if (icon !== null)
    return (
      <img
        src={pictures.get(icon) ?? icon}
        // The icon's own address; `src` may be the decoded copy from the folder's icons.
        data-icon={icon}
        alt=""
        // Decoded ahead by `prepareEntries`, so drawing it waits for nothing.
        decoding="sync"
        draggable={false}
        className={`${className} object-contain`}
      />
    );
  return <NimbusIcon type={type} name={name} className={className} />;
}
