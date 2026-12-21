import { BlobReader, configure, ZipReader } from "foliate-js/vendor/zip.js";
import type { ZipEntry } from "foliate-js/vendor/zip.js";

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
 * `MAX_DIRECTORY_BYTES`, an entry past `MAX_ENTRY_BYTES` once extracted, and the book once it
 * has extracted `MAX_TOTAL_BYTES` in all, whatever its entries claim.
 */
const TAIL_BYTES = 64 * 1024;
const READ_AHEAD = 64 * 1024;
const CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_ENTRIES = 10_000;
const MAX_DIRECTORY_BYTES = 8 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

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
      : `The book could not be downloaded (the server answered ${status}). Try again, or download it.`,
  );

/** The counted first request; the module keeps it so a remounted reader waits for it. */
const openings = new Map<string, Promise<Opening>>();

async function first(url: string): Promise<Opening> {
  // No abort signal: this may be a public link's one counted view.
  const response = await fetch(url, {
    headers: { Range: `bytes=-${TAIL_BYTES}` },
    cache: "no-store",
  });
  if (response.status === 200) {
    const whole = await response.blob();
    return {
      size: whole.size,
      etag: response.headers.get("etag"),
      tail: { start: 0, bytes: new Uint8Array(0) },
      whole,
    };
  }
  if (response.status !== 206) throw refusal(response.status);
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    response.headers.get("content-range") ?? "",
  );
  if (!range)
    throw new BookUnreadable(
      "The server sent part of the book without saying which part. Download it to read it.",
    );
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    size: Number(range[3]),
    etag: response.headers.get("etag"),
    tail: { start: Number(range[1]), bytes },
    whole: null,
  };
}

function opening(url: string) {
  const known = openings.get(url);
  if (known) return known;
  const started = first(url);
  openings.set(url, started);
  void started.then(
    () => openings.delete(url),
    () => openings.delete(url),
  );
  return started;
}

/**
 * zip.js reads through a `Reader`; only `BlobReader` is exported, so this one stands on it and
 * reads ranges instead of a Blob.
 */
class RangeReader extends BlobReader {
  readonly #url: string;
  readonly #etag: string | null;
  readonly #total: number;
  readonly #signal: AbortSignal;
  #segments: Segment[];
  #cached: number;

  constructor(url: string, found: Opening, signal: AbortSignal) {
    super(new Blob());
    this.#url = url;
    this.#etag = found.etag;
    this.#total = found.size;
    this.#signal = signal;
    this.#segments = [found.tail];
    this.#cached = found.tail.bytes.byteLength;
  }

  override init() {
    this.size = this.#total;
    this.initialized = true;
  }

  override async readUint8Array(index: number, length: number) {
    const end = Math.min(index + length, this.#total);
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

/** The book at `url`. `signal` stops its later ranges, as closing the book does. */
async function open(url: string, signal: AbortSignal): Promise<BookArchive> {
  const found = await opening(url);
  if (found.whole === null) {
    const claims = directoryClaims(found.tail.bytes);
    if (claims === null)
      throw new BookUnreadable(
        "This file is not an EPUB book: it is not a ZIP archive. Download it to open it with another app.",
      );
    if (claims.entries > MAX_ENTRIES || claims.bytes > MAX_DIRECTORY_BYTES)
      throw new BookUnreadable(
        `This book has more than ${MAX_ENTRIES.toLocaleString()} files inside it, too many to read here. Download it to read it in a book app.`,
      );
  }
  const reader = new ZipReader(
    found.whole
      ? new BlobReader(found.whole)
      : new RangeReader(url, found, signal),
  );
  const entries = new Map<string, ZipEntry>();
  let listed = 0;
  for (const entry of await reader.getEntries()) {
    listed += 1;
    if (listed > MAX_ENTRIES)
      throw new BookUnreadable(
        `This book has more than ${MAX_ENTRIES.toLocaleString()} files inside it, too many to read here. Download it to read it in a book app.`,
      );
    if (!entry.directory && !entries.has(entry.filename))
      entries.set(entry.filename, entry);
  }
  let extracted = 0;
  const tooLarge = () =>
    new BookUnreadable(
      "Part of this book is larger than the reader opens. Download it to read it in a book app.",
    );
  /** One entry's bytes, stopped as soon as they pass either cap. */
  const bytes = async (entry: ZipEntry) => {
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) throw tooLarge();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    let refused = false;
    const writable = new WritableStream<Uint8Array<ArrayBuffer>>({
      write(chunk) {
        size += chunk.byteLength;
        extracted += chunk.byteLength;
        if (size > MAX_ENTRY_BYTES || extracted > MAX_TOTAL_BYTES) {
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
    }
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
