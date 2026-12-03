/**
 * Every icon a folder's entries use, in one response, so a page can draw a folder's rows with
 * their final icons without a request per icon. The server lists the folder with the caller's
 * own access, resolves each entry in both color schemes and sends the pictures and what each
 * entry resolved to; the page preloads this URL beside the listing, and the browser decodes the
 * pictures before rows show. Rows draw from it before the icon set's manifest has loaded.
 */
export type FolderIcons = {
  /** Pictures by icon file name. */
  pictures: ReadonlyMap<string, Blob>;
  /** Each entry's icon, by `FolderIcons.key`; entries past `maxResolvedEntries` are left out. */
  entries: ReadonlyMap<string, EntryIcons>;
};

/** An entry's icon file name in each scheme, or null where Nimbus's own icon stands in. */
export type EntryIcons = { light: string | null; dark: string | null };

/** Pictures per response, at most: rows further down a huge folder load theirs as they come. */
export const maxFolderIcons = 300;
/** Entries resolved per response, at most: past it, rows wait for the set's manifest. */
export const maxResolvedEntries = 2000;

const iconFile = /^[a-f0-9]{32}\.(svg|png)$/;

/** The URL of a folder's icons in the set whose manifest is at `manifest`. */
export const folderIconsUrl = (manifest: string, folder: string) =>
  `${manifest.slice(0, manifest.lastIndexOf("/") + 1)}folder-icons?path=${encodeURIComponent(folder)}`;

/**
 * The response body: icon file names to SVG text or base64 PNG; and, by entry key, each entry's
 * light and dark icon as an index into `names`, or -1 for Nimbus's own.
 */
export type FolderIconsBody = {
  icons: Record<string, string>;
  names: string[];
  entries: Record<string, [light: number, dark: number]>;
};

/** An entry's key in `entries`: folders and files of one name can resolve differently. */
const key = (type: string, name: string) =>
  `${type === "dir" ? "d" : "f"}/${name}`;

const decodeBase64 = (text: string) =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The pictures in a response, by icon file name; anything unexpected is left out. */
function picturesIn(listed: unknown) {
  const icons = new Map<string, Blob>();
  if (!isRecord(listed)) return icons;
  for (const [name, content] of Object.entries(listed)) {
    if (!iconFile.test(name) || typeof content !== "string") continue;
    if (icons.size >= maxFolderIcons) break;
    try {
      icons.set(
        name,
        name.endsWith(".svg")
          ? new Blob([content], { type: "image/svg+xml" })
          : new Blob([decodeBase64(content)], { type: "image/png" }),
      );
    } catch {
      // Malformed base64: that picture loads on its own instead.
    }
  }
  return icons;
}

/** What each entry resolved to; entries that do not check out are left out. */
function entriesIn(names: unknown, listed: unknown) {
  const entries = new Map<string, EntryIcons>();
  if (
    !Array.isArray(names) ||
    !names.every((name) => typeof name === "string" && iconFile.test(name)) ||
    !isRecord(listed)
  )
    return entries;
  const files: string[] = names.filter(
    (name): name is string => typeof name === "string",
  );
  const icon = (index: unknown): string | null | undefined =>
    index === -1
      ? null
      : typeof index === "number" && Number.isInteger(index)
        ? files[index]
        : undefined;
  for (const [entry, pair] of Object.entries(listed)) {
    if (entries.size >= maxResolvedEntries) break;
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [light, dark] = [icon(pair[0]), icon(pair[1])];
    if (light !== undefined && dark !== undefined)
      entries.set(entry, { light, dark });
  }
  return entries;
}

/** The pictures and entries in a response; anything unexpected is left out. */
function parse(value: unknown): FolderIcons {
  if (!isRecord(value)) return { pictures: new Map(), entries: new Map() };
  return {
    pictures: picturesIn(value.icons),
    entries: entriesIn(value.names, value.entries),
  };
}

export const FolderIcons = { key, parse } as const;
