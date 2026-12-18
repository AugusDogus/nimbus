import {
  DatabaseContents,
  type DatabaseListing,
  type DatabaseRows,
} from "./database-contents";
import { FileKind } from "./file-kind";

/**
 * What the server reads about a file no browser shows by itself: an archive's entries, a
 * database's tables and rows, or a file's first bytes for a hex view. Shared by the inspect endpoints and the views that show
 * them, which load this module only once such a file is opened.
 */
export type ArchiveItem = {
  /** The entry's path inside the archive, `/`-separated, without a leading `./`. */
  name: string;
  type: "file" | "dir" | "link";
  /** Bytes once extracted; null for folders and links. */
  size: number | null;
  /** Milliseconds since the epoch, or null when the archive records none. */
  mtime: number | null;
};

export type ArchiveListing =
  | {
      type: "entries";
      entries: ArchiveItem[];
      /**
       * Why the list stops early: too many entries or names, too long to read, or an error
       * partway, as in an archive cut short.
       */
      truncated: "entries" | "time" | "damaged" | null;
    }
  | {
      type: "compressed";
      /** The inner file's name, from the header or else the archive's name. */
      name: string;
      /** Bytes once decompressed, when the format records it. */
      size: number | null;
    }
  /** Not an archive the server reads, such as a console disc image named `.iso`. */
  | { type: "unreadable" };

export type FileInspection =
  | {
      type: "archive";
      listing: ArchiveListing;
      /** Whether this viewer may download an entry, not only preview it. */
      downloads: boolean;
    }
  | { type: "database"; listing: DatabaseListing }
  | { type: "table"; rows: DatabaseRows }
  | {
      type: "bytes";
      /** The whole file's size and modification time. */
      size: number;
      mtime: number;
      /** What the file most likely is, as the server reads its first bytes. */
      label: string;
      /** The first bytes, base64, or null where a preview-only link sends none. */
      head: string | null;
    };

/*
 * Answers are checked by hand rather than with zod: zod's code is shared with pages that load
 * it at startup, and schema builders used only here would be bundled with it there.
 */
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null;
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isCountOrNull = (value: unknown): value is number | null =>
  value === null || isCount(value);

function parseItem(value: unknown): ArchiveItem | null {
  if (!isFields(value)) return null;
  const { name, type, size, mtime } = value;
  return typeof name === "string" &&
    (type === "file" || type === "dir" || type === "link") &&
    isCountOrNull(size) &&
    isCountOrNull(mtime)
    ? { name, type, size, mtime }
    : null;
}

function parseListing(value: unknown): ArchiveListing | null {
  if (!isFields(value)) return null;
  if (value.type === "unreadable") return { type: "unreadable" };
  if (value.type === "compressed")
    return typeof value.name === "string" && isCountOrNull(value.size)
      ? { type: "compressed", name: value.name, size: value.size }
      : null;
  const { entries, truncated } = value;
  if (
    value.type !== "entries" ||
    !Array.isArray(entries) ||
    !(
      truncated === null ||
      truncated === "entries" ||
      truncated === "time" ||
      truncated === "damaged"
    )
  )
    return null;
  const items: ArchiveItem[] = [];
  for (const entry of entries) {
    const item = parseItem(entry);
    if (item === null) return null;
    items.push(item);
  }
  return { type: "entries", entries: items, truncated };
}

/** The inspect endpoint's answer, or an error when it is not one. */
function parse(body: unknown): FileInspection {
  if (isFields(body)) {
    if (body.type === "archive" && typeof body.downloads === "boolean") {
      const listing = parseListing(body.listing);
      if (listing !== null)
        return { type: "archive", listing, downloads: body.downloads };
    }
    if (body.type === "database") {
      const listing = DatabaseContents.parseListing(body.listing);
      if (listing !== null) return { type: "database", listing };
    }
    if (body.type === "table") {
      const rows = DatabaseContents.parseRows(body.rows);
      if (rows !== null) return { type: "table", rows };
    }
    const { size, mtime, label, head } = body;
    if (
      body.type === "bytes" &&
      isCount(size) &&
      isCount(mtime) &&
      typeof label === "string" &&
      (head === null || typeof head === "string")
    )
      return { type: "bytes", size, mtime, label, head };
  }
  throw new Error(
    "Nimbus answered with something other than this file's contents. Reload to try again.",
  );
}

/** Leading bytes a hex view asks for: a first screenful's worth, then more on request. */
const headSizes = [64 * 1024, 256 * 1024] as const;
type HeadSize = (typeof headSizes)[number];

/**
 * The inspect endpoint for a file's inline preview URL, or null for one it does not know: the
 * drive's `/api/files/inspect`, or `/inspect` under a public link's own endpoint, which
 * receives the link's cookies.
 */
function endpoint(previewUrl: string): string | null {
  const url = new URL(previewUrl, "http://nimbus.invalid");
  const path = url.searchParams.get("path");
  const share = /^\/api\/share\/([^/]+)$/.exec(url.pathname)?.[1];
  const base =
    url.pathname === "/api/files/download"
      ? "/api/files/inspect"
      : share === undefined
        ? null
        : `/api/share/${share}/inspect`;
  return base === null || path === null
    ? null
    : `${base}?${new URLSearchParams({ path })}`;
}

async function load(
  url: string,
  signal?: AbortSignal,
): Promise<FileInspection> {
  const response = await fetch(url, { cache: "no-store", signal });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      isFields(body) && typeof body.error === "string"
        ? body.error
        : "Nimbus could not read this file. Download it to open it on your device.",
    );
  }
  return parse(body);
}

/** The largest entry read out of an archive, for a preview or a download. */
const maxEntryBytes = 64 * 1024 * 1024;

/**
 * How an archive's entry named `name` shows in the preview: as text, served as plain text, as
 * a raster image, or not at all. SVG is markup, so it is never shown from an archive. An entry
 * whose name says nothing is text when its first bytes are.
 */
function entryView(name: string): "text" | "image" | null {
  const kind = FileKind.of(name);
  if (FileKind.isText(kind) || kind.type === "unknown") return "text";
  return kind.type === "image" && kind.mime !== "image/svg+xml"
    ? "image"
    : null;
}

export const FileInspection = {
  headSizes,
  maxEntryBytes,
  /** Whether an entry of `size` bytes is too large to read out whole, as an image or download. */
  tooLarge: (size: number | null) => size !== null && size > maxEntryBytes,
  entryView,
  isHeadSize: (value: number): value is HeadSize =>
    headSizes.some((size) => size === value),
  endpoint,
  /** An inspect endpoint's answer, checked. */
  parse,
  /**
   * An archive's entries or a database's tables, from the inspect endpoint `url`. On a public
   * link this request is the counted view, so it takes no abort signal: a query that does not
   * read one keeps its request going when its view unmounts, and a view mounted again, as
   * React's StrictMode does in development, waits for that request instead of sending another
   * that could find the link's views used up.
   */
  archive: (url: string) => load(url),
  /** The first rows of a database's table `table`, from the inspect endpoint `url`. */
  table: (url: string, table: string, signal?: AbortSignal) =>
    load(`${url}&${new URLSearchParams({ table })}`, signal),
  /** The first `bytes` of a file, from the inspect endpoint `url`; a counted view, as `archive`. */
  head: (url: string, bytes: HeadSize) => load(`${url}&bytes=${bytes}`),
  /** One entry of an archive, shown inline, or as a download with `download`. */
  entryUrl: (url: string, entry: string, download = false) =>
    `${url}&${new URLSearchParams({ entry, ...(download ? { download: "1" } : {}) })}`,
} as const;
