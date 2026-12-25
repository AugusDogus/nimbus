import path from "node:path";
import * as Effect from "effect/Effect";
import { io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { XmlTree, type XmlElement } from "@nimbus/documents/xml-tree";
import { FileSignature, type SignatureId } from "@/lib/file-signature";
import { ArchiveContentsEffects, type OpenedArchive } from "./archive-contents";
import { previewPromise } from "./preview-runtime";

/**
 * What an EPUB says about itself, read on the server without unpacking it: the ZIP's central
 * directory lists its entries, then bounded bsdtar runs read `META-INF/container.xml`, the
 * package document it names and, for a thumbnail, the cover picture. Books are hostile: the
 * directory is refused past `maxEntries` or `maxDirectoryBytes`, and each part read is refused
 * when it claims, or turns out, to be larger than its cap.
 */

/** Entries a book may have; more is refused before anything is extracted. */
const maxEntries = 10_000;
/** The central directory's size, read whole into memory. */
const maxDirectoryBytes = 4 * 1024 * 1024;
const maxContainerBytes = 64 * 1024;
const maxPackageBytes = 2 * 1024 * 1024;
const maxCoverBytes = 16 * 1024 * 1024;
/** Longest title or author kept, in characters. */
const maxText = 500;
/** Nodes one title or author's text is read from; the rest is never walked. */
const maxTextNodes = 1024;

/** The end of central directory record: 22 bytes, then a comment of up to 65 535. */
const endRecordBytes = 22;
const maxCommentBytes = 0xffff;

export type EpubFacts = {
  title: string | null;
  author: string | null;
  /** The cover picture's entry, when the package names one in a format thumbnails decode. */
  cover: string | null;
};

const nothing: EpubFacts = { title: null, author: null, cover: null };

/** The directory's entries: name to the size each claims once extracted. */
export type Directory = ReadonlyMap<string, number>;

export type DirectoryRead =
  | { type: "ready"; entries: Directory }
  | { type: "too-large" }
  | { type: "damaged" };

/**
 * The entries of the central directory a ZIP's `tail` (its last bytes, ending at `size`)
 * points to, read through `readAt`. ZIP64 books, which would need more than 65 535 entries or
 * 4 GB, are refused as too large.
 */
async function directory(
  size: number,
  readAt: (position: number, length: number) => Promise<Uint8Array>,
): Promise<DirectoryRead> {
  const tailLength = Math.min(size, endRecordBytes + maxCommentBytes);
  const tail = await readAt(size - tailLength, tailLength);
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let end = -1;
  for (let at = tail.byteLength - endRecordBytes; at >= 0; at--)
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  if (end === -1) return { type: "damaged" };
  const count = view.getUint16(end + 10, true);
  const length = view.getUint32(end + 12, true);
  const offset = view.getUint32(end + 16, true);
  if (count === 0xffff || offset === 0xffffffff || length === 0xffffffff)
    return { type: "too-large" };
  if (count > maxEntries || length > maxDirectoryBytes)
    return { type: "too-large" };
  if (offset + length > size) return { type: "damaged" };
  const bytes = await readAt(offset, length);
  if (bytes.byteLength !== length) return { type: "damaged" };
  const records = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  );
  const names = new TextDecoder();
  const entries = new Map<string, number>();
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (at + 46 > length || records.getUint32(at, true) !== 0x02014b50)
      return { type: "damaged" };
    const extracted = records.getUint32(at + 24, true);
    const nameLength = records.getUint16(at + 28, true);
    const extra = records.getUint16(at + 30, true);
    const comment = records.getUint16(at + 32, true);
    if (at + 46 + nameLength > length) return { type: "damaged" };
    const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (!entries.has(name)) entries.set(name, extracted);
    at += 46 + nameLength + extra + comment;
  }
  return { type: "ready", entries };
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

function elements(root: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement) => {
    for (const child of node.children)
      if (typeof child !== "string") {
        if (localName(child.name) === name) found.push(child);
        visit(child);
      }
  };
  visit(root);
  return found;
}

const attribute = (element: XmlElement, name: string) =>
  Object.entries(element.attributes).find(
    ([key]) => localName(key) === name,
  )?.[1];

/**
 * The text inside `element`, in order, from at most `maxTextNodes` nodes and a few times what a
 * title shows: authors nested in one another would otherwise each walk the whole tree below.
 */
function textOf(element: XmlElement) {
  let text = "";
  let visited = 0;
  const path = [{ node: element, next: 0 }];
  for (
    let top = path.at(-1);
    top && visited < maxTextNodes && text.length <= maxText * 4;
    top = path.at(-1)
  ) {
    const child = top.node.children[top.next];
    if (child === undefined) {
      path.pop();
      continue;
    }
    top.next += 1;
    visited += 1;
    if (typeof child === "string") text += child;
    else path.push({ node: child, next: 0 });
  }
  return text;
}

/** Text as a title or name shows: spaces joined, trimmed and capped. Empty is null. */
function shown(text: string) {
  const joined = text.replace(/\s+/g, " ").trim();
  return joined === "" ? null : joined.slice(0, maxText);
}

/** The package document `container.xml` names, or null when it names none. */
function packagePath(container: string) {
  const read = XmlTree.read(container);
  if (read.type !== "ready") return null;
  const rootfiles = elements(read.root, "rootfile");
  const chosen =
    rootfiles.find(
      (rootfile) =>
        attribute(rootfile, "media-type") === "application/oebps-package+xml",
    ) ?? rootfiles[0];
  const full = chosen && attribute(chosen, "full-path");
  return full ? resolve("", full) : null;
}

/**
 * `href`, relative to the directory `base`, as an entry's name: decoded and normalized, or
 * null when it leaves the book or names another scheme.
 */
function resolve(base: string, href: string) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split("#")[0] ?? "");
  } catch {
    return null;
  }
  const joined = path.posix.normalize(path.posix.join(base, decoded));
  return joined === "." || joined.startsWith("../") ? null : joined;
}

/** Pictures thumbnails are drawn from, as the manifest names them, a common mistake included. */
const coverTypes = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
]);

/** The same pictures, as their bytes name them: the manifest's type is only a claim. */
const coverSignatures: ReadonlySet<SignatureId> = new Set([
  "jpeg",
  "png",
  "gif",
  "webp",
]);

/** The title, authors and cover entry a package document at `opfPath` names. */
function facts(opf: string, opfPath: string): EpubFacts {
  const read = XmlTree.read(opf);
  if (read.type !== "ready") return nothing;
  const root = read.root;
  const metadata = elements(root, "metadata")[0];
  const title = metadata && elements(metadata, "title")[0];
  const authors = metadata
    ? elements(metadata, "creator")
        .map((creator) => shown(textOf(creator)))
        .filter((name) => name !== null)
    : [];
  const items = elements(root, "item");
  const cover =
    items.find((item) =>
      (attribute(item, "properties") ?? "")
        .split(/\s+/)
        .includes("cover-image"),
    ) ??
    (() => {
      // EPUB 2: <meta name="cover" content="the item's id">.
      const id = metadata
        ? elements(metadata, "meta").find(
            (meta) => attribute(meta, "name") === "cover",
          )
        : undefined;
      const content = id && attribute(id, "content");
      return content
        ? items.find((item) => attribute(item, "id") === content)
        : undefined;
    })();
  const href = cover && attribute(cover, "href");
  const type = cover && attribute(cover, "media-type");
  return {
    title: title ? shown(textOf(title)) : null,
    author: authors.length ? shown(authors.join(", ")) : null,
    cover:
      href && type && coverTypes.has(type.toLowerCase())
        ? resolve(path.posix.dirname(opfPath), href)
        : null,
  };
}

/** One entry's text, or null when the directory lacks it or it is larger than `cap`. */
const entryBytes = Effect.fn("EpubPackage.entryBytes")(function* (
  file: OpenedArchive,
  entries: Directory,
  name: string,
  cap: number,
  signal: AbortSignal,
) {
  const claimed = entries.get(name);
  if (claimed === undefined || claimed > cap) return null;
  const read = yield* ArchiveContentsEffects.entry(file, name, signal, cap);
  return read.complete ? read.bytes : null;
});

const listed = Effect.fn("EpubPackage.listed")(function* (file: OpenedArchive) {
  return yield* io("read book directory", () =>
    directory(file.stats.size, async (position, length) => {
      const buffer = new Uint8Array(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await file.handle.read(
          buffer,
          read,
          length - read,
          position + read,
        );
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return buffer.subarray(0, read);
    }),
  );
});

/**
 * The book's facts. A book that is damaged, too large or names nothing has none; a failure to
 * read it, such as bsdtar running out of time, fails.
 */
const read = Effect.fn("EpubPackage.read")(function* (
  file: OpenedArchive,
  signal: AbortSignal,
): Effect.fn.Return<{ facts: EpubFacts; entries: Directory }, DriveFailure> {
  const list = yield* listed(file);
  if (list.type !== "ready") return { facts: nothing, entries: new Map() };
  const { entries } = list;
  const container = yield* entryBytes(
    file,
    entries,
    "META-INF/container.xml",
    maxContainerBytes,
    signal,
  );
  const opfPath = container && packagePath(container.toString("utf8"));
  const opf =
    opfPath &&
    (yield* entryBytes(file, entries, opfPath, maxPackageBytes, signal));
  if (!opfPath || !opf) return { facts: nothing, entries };
  const found = facts(opf.toString("utf8"), opfPath);
  return {
    facts: {
      ...found,
      cover:
        found.cover !== null && entries.has(found.cover) ? found.cover : null,
    },
    entries,
  };
});

/**
 * The cover picture's bytes, or null when the book has none within `maxCoverBytes` whose bytes
 * are a format thumbnails decode.
 */
const cover = Effect.fn("EpubPackage.cover")(function* (
  file: OpenedArchive,
  signal: AbortSignal,
) {
  const { facts: found, entries } = yield* read(file, signal);
  if (found.cover === null) return null;
  const bytes = yield* entryBytes(
    file,
    entries,
    found.cover,
    maxCoverBytes,
    signal,
  );
  return bytes !== null &&
    coverSignatures.has(FileSignature.identify(bytes, "").id)
    ? bytes
    : null;
});

export const EpubPackage = {
  maxEntries,
  directory,
  packagePath,
  facts,
  read: previewPromise(read),
  cover: previewPromise(cover),
} as const;

export const EpubPackageEffects = { read, cover } as const;
