import { BlobReader, configure, ZipReader } from "foliate-js/vendor/zip.js";
import type { ZipEntry } from "foliate-js/vendor/zip.js";
import { BookBudget } from "./book-budget";
import { ResponseBytes } from "./response-bytes";

/**
 * An EPUB read from its preview URL a byte range at a time, so a large illustrated book shows
 * its first page after a few hundred kilobytes, not after the whole file.
 *
 * The first request asks for the book's last bytes, which hold the ZIP's directory, and says how
 * large the file is and which version it is (its ETag). On a public link with a limited number
 * of views that response is the one counted view, and it sets a cookie that lets later ranges
 * of the same version continue it, so every other range waits for it. Later ranges ask for the
 * same version with If-Range and If-Match: a file replaced meanwhile is refused (412), or sent
 * whole (200), and either stops the book rather than mixing two versions.
 *
 * Books are hostile: the directory is refused past `MAX_ENTRIES` entries or
 * `MAX_DIRECTORY_BYTES`, as its end record claims and as the ZIP reader then reads it: listing
 * reads at most `MAX_LISTING_BYTES`, from ranges or from a book the server sent whole. What it
 * extracts is held to the book budget, as a Kindle book's decoding is: an entry is refused past
 * `BookBudget.resourceBytes` once extracted, and the book once the entries it holds pass
 * `BookBudget.totalBytes` of its size, whatever they claim. An entry read again, as a page shown
 * again, counts once.
 */
const TAIL_BYTES = 64 * 1024;
const READ_AHEAD = 64 * 1024;
const CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_ENTRIES = 10_000;
const MAX_DIRECTORY_BYTES = 8 * 1024 * 1024;
/**
 * What listing may read: the directory, the ZIP reader's search for the end record through the
 * last megabyte, and the archive comment.
 */
const MAX_LISTING_BYTES = MAX_DIRECTORY_BYTES + 1024 * 1024 + 128 * 1024;

configure({ useWebWorkers: false });

/** Why a book could not be read, as the reader tells its viewer. */
export class BookUnreadable extends Error {
  override name = "BookUnreadable";
}

type Segment = { start: number; bytes: Uint8Array };

/** The answer to the first request: the file's size, version and last bytes. */
type Opening = {
  size: number;
  etag: string | null;
  tail: Segment;
  /** The whole file, when the server sent it instead of a range. */
  whole: Blob | null;
};

const refusal = (status: number) =>
  new BookUnreadable(
    status === 404 || status === 403
      ? "This book is no longer available here. The link may have expired or used up its views."
      : status === 412
        ? "This book changed after this page opened. Reload the page to read the new version."
        : `The book could not be downloaded (the server answered ${status}). Try again, or download it.`,
  );

/** The counted first request; the module keeps it so a remounted reader waits for it. */
const openings = new Map<string, Promise<Opening>>();

async function first(url: string, version: string | null): Promise<Opening> {
  // No abort signal: this may be a public link's one counted view. Naming the version the page
  // read, it fails (412) before counting one for a book replaced since.
  const headers: Record<string, string> = { Range: `bytes=-${TAIL_BYTES}` };
  if (version !== null) headers["If-Match"] = version;
  const response = await fetch(url, { headers, cache: "no-store" });
  if (response.status === 200) {
    const whole = await response.blob();
    return {
      size: whole.size,
      etag: response.headers.get("etag"),
      tail: { start: 0, bytes: new Uint8Array(0) },
      whole,
    };
  }
  if (response.status !== 206) {
    await response.body?.cancel();
    throw refusal(response.status);
  }
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    response.headers.get("content-range") ?? "",
  );
  if (!range) {
    await response.body?.cancel();
    throw new BookUnreadable(
      "The server sent part of the book without saying which part. Download it to read it.",
    );
  }
  // Read no further than the range it names, which is no more than was asked for.
  const length = Number(range[2]) - Number(range[1]) + 1;
  const cutShort = () =>
    new BookUnreadable(
      "Part of the book did not arrive. Check your connection and open it again.",
    );
  if (length < 1 || length > TAIL_BYTES) {
    await response.body?.cancel();
    throw cutShort();
  }
  const bytes = await ResponseBytes.read(response, length);
  if (bytes === "too-large" || bytes.byteLength !== length) throw cutShort();
  return {
    size: Number(range[3]),
    etag: response.headers.get("etag"),
    tail: { start: Number(range[1]), bytes },
    whole: null,
  };
}

function opening(url: string, version: string | null) {
  const key = `${url}\0${version ?? ""}`;
  const known = openings.get(key);
  if (known) return known;
  const started = first(url, version);
  openings.set(key, started);
  void started.then(
    () => openings.delete(key),
    () => openings.delete(key),
  );
  return started;
}

const directoryTooLarge = () =>
  new BookUnreadable(
    `This book has more than ${MAX_ENTRIES.toLocaleString()} files inside it, too many to read here. Download it to read it in a book app.`,
  );

/**
 * zip.js reads through a `Reader`; only `BlobReader` is exported, so this one stands on it and
 * reads ranges, or the whole book when the server sent it whole. Until `listed`, its reads stop
 * at `MAX_LISTING_BYTES` in all, before fetching or copying what would pass it.
 */
class BookReader extends BlobReader {
  readonly #url: string;
  readonly #etag: string | null;
  readonly #total: number;
  readonly #whole: Blob | null;
  readonly #signal: AbortSignal;
  #segments: Segment[];
  #cached: number;
  #listing: number | null = MAX_LISTING_BYTES;

  constructor(url: string, found: Opening, signal: AbortSignal) {
    super(new Blob());
    this.#url = url;
    this.#etag = found.etag;
    this.#total = found.size;
    this.#whole = found.whole;
    this.#signal = signal;
    this.#segments = [found.tail];
    this.#cached = found.tail.bytes.byteLength;
  }

  override init() {
    this.size = this.#total;
    this.initialized = true;
  }

  /** The directory is read: later reads are entries, each capped as it is extracted. */
  listed() {
    this.#listing = null;
  }

  override async readUint8Array(index: number, length: number) {
    const end = Math.min(index + length, this.#total);
    if (this.#listing !== null) {
      this.#listing -= Math.max(0, end - index);
      if (this.#listing < 0) throw directoryTooLarge();
    }
    if (this.#whole)
      return new Uint8Array(await this.#whole.slice(index, end).arrayBuffer());
    const hit = this.#segments.find(
      (segment) =>
        segment.start <= index &&
        segment.start + segment.bytes.byteLength >= end,
    );
    if (hit) return hit.bytes.slice(index - hit.start, end - hit.start);
    const last =
      Math.min(index + Math.max(length, READ_AHEAD), this.#total) - 1;
    const headers: Record<string, string> = { Range: `bytes=${index}-${last}` };
    if (this.#etag) {
      headers["If-Range"] = this.#etag;
      headers["If-Match"] = this.#etag;
    }
    const response = await fetch(this.#url, {
      headers,
      cache: "no-store",
      signal: this.#signal,
    });
    if (response.status === 200 || response.status === 412) {
      await response.body?.cancel();
      throw new BookUnreadable(
        "This book changed while it was open. Open it again to read the new version.",
      );
    }
    if (response.status !== 206) throw refusal(response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== last - index + 1)
      throw new BookUnreadable(
        "Part of the book did not arrive. Check your connection and open it again.",
      );
    this.#remember({ start: index, bytes });
    return bytes.slice(0, end - index);
  }

  #remember(segment: Segment) {
    this.#segments.push(segment);
    this.#cached += segment.bytes.byteLength;
    // The tail, with the directory, stays; the oldest other reads go first.
    while (this.#cached > CACHE_BYTES && this.#segments.length > 2) {
      const [, dropped] = this.#segments.splice(1, 1);
      this.#cached -= dropped?.bytes.byteLength ?? 0;
    }
  }
}

/** The entry count and directory size the end of central directory record states. */
function directoryClaims(tail: Uint8Array) {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let at = tail.byteLength - 22; at >= 0; at--)
    if (view.getUint32(at, true) === 0x06054b50)
      return {
        entries: view.getUint16(at + 10, true),
        bytes: view.getUint32(at + 12, true),
      };
  return null;
}

/** `<base>` elements, opening or closing, as written in a book's markup. */
const baseTags = /<\/?base(?=[\s/>])[^>]*>/gi;

/** What Foliate's EPUB reads the book through. */
export type BookArchive = {
  loadText: (name: string) => Promise<string> | null;
  loadBlob: (name: string, type?: string) => Promise<Blob> | null;
  getSize: (name: string) => number;
  close: () => Promise<void>;
};

/**
 * The book at `url`, as of `version` when the page read one. `signal` stops its later ranges,
 * as closing the book does.
 */
async function open(
  url: string,
  signal: AbortSignal,
  version: string | null = null,
): Promise<BookArchive> {
  const found = await opening(url, version);
  const claims = directoryClaims(
    found.whole
      ? new Uint8Array(await found.whole.slice(-TAIL_BYTES).arrayBuffer())
      : found.tail.bytes,
  );
  if (claims === null)
    throw new BookUnreadable(
      "This file is not an EPUB book: it is not a ZIP archive. Download it to open it with another app.",
    );
  if (claims.entries > MAX_ENTRIES || claims.bytes > MAX_DIRECTORY_BYTES)
    throw directoryTooLarge();
  const source = new BookReader(url, found, signal);
  const reader = new ZipReader(source);
  const entries = new Map<string, ZipEntry>();
  let listed = 0;
  // One entry at a time, so a directory claiming more than the cap stops at it.
  for await (const entry of reader.getEntriesGenerator()) {
    listed += 1;
    if (listed > MAX_ENTRIES) throw directoryTooLarge();
    if (!entry.directory && !entries.has(entry.filename))
      entries.set(entry.filename, entry);
  }
  source.listed();
  const totalBytes = BookBudget.totalBytes(found.size);
  /**
   * What the book holds: each entry once, at its last extraction's size, since Foliate extracts
   * an entry again only after releasing it, and the extractions still running.
   */
  const held = new Map<string, number>();
  let heldBytes = 0;
  let extracting = 0;
  const tooLarge = () =>
    new BookUnreadable(
      "Part of this book is larger than the reader opens. Download it to read it in a book app.",
    );
  /** One entry's bytes, stopped as soon as they pass either cap. */
  const bytes = async (entry: ZipEntry) => {
    if (entry.uncompressedSize > BookBudget.resourceBytes) throw tooLarge();
    const before = () => held.get(entry.filename) ?? 0;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    let refused = false;
    const writable = new WritableStream<Uint8Array<ArrayBuffer>>({
      write(chunk) {
        size += chunk.byteLength;
        extracting += chunk.byteLength;
        if (
          size > BookBudget.resourceBytes ||
          heldBytes - before() + extracting > totalBytes
        ) {
          refused = true;
          throw tooLarge();
        }
        chunks.push(chunk);
      },
    });
    try {
      await entry.getData({ writable }, { signal });
    } catch (error) {
      if (refused) throw tooLarge();
      throw error;
    } finally {
      extracting -= size;
    }
    heldBytes += size - before();
    held.set(entry.filename, size);
    return chunks;
  };
  return {
    loadText: (name) => {
      const entry = entries.get(name);
      if (!entry) return null;
      // Without its <base>, even the reader's first parse of a page never takes another base
      // address, which the app's own policy would refuse. Cleaning removes the rest.
      return bytes(entry).then((chunks) =>
        new Blob(chunks).text().then((text) => text.replace(baseTags, "")),
      );
    },
    loadBlob: (name, type) => {
      const entry = entries.get(name);
      if (!entry) return null;
      return bytes(entry).then(
        (chunks) => new Blob(chunks, type ? { type } : undefined),
      );
    },
    getSize: (name) => entries.get(name)?.uncompressedSize ?? 0,
    close: () => reader.close(),
  };
}

export const BookArchive = { open } as const;
