import {
  MOBI,
  ProtectedBookError,
  TextTooLargeError,
} from "foliate-js/mobi.js";
import { BookBudget } from "./book-budget";
import { Inflate } from "./inflate";
import { ResponseBytes } from "./response-bytes";

/**
 * A Kindle book (MOBI or AZW3) read whole from its preview URL, for Foliate's MOBI reader, which
 * reads records from anywhere in the file. Kindle books are rarely large, so the reader loads at
 * most `MAX_BOOK_BYTES`.
 *
 * The first request asks for the book's first `HEAD_BYTES`, which say how large the file is,
 * which version it is (its ETag) and, in record 0's PalmDOC header, whether the text is
 * encrypted: a book too large or copy-protected is refused there, before the rest is fetched.
 * On a public link with a limited number of views that request is the one counted view, so it
 * carries no abort signal, and a reader mounted again while it runs waits for the same one. Its
 * cookie lets the second request, for the rest of the same version, continue that view; a file
 * replaced meanwhile is refused (412) or sent whole (200), and either stops the book.
 */

export const MAX_BOOK_BYTES = 64 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
/** The PalmDB header and the first record's start, which the encryption check needs. */
const PALM_BYTES = 86;

export type KindleFile =
  | { type: "ready"; book: Blob }
  /** Record 0 says the text is encrypted: the book is never decrypted or shown. */
  | { type: "protected" }
  | { type: "too-large"; limit: number }
  | { type: "unreadable"; message: string };

const unreadable = (message: string): KindleFile => ({
  type: "unreadable",
  message,
});

const refusal = (status: number) =>
  unreadable(
    status === 404 || status === 403
      ? "This book is no longer available here. The link may have expired or used up its views."
      : status === 412
        ? "This book changed after this page opened. Reload the page to read the new version."
        : `The book could not be downloaded (the server answered ${status}). Try again later.`,
  );

const tooLarge: KindleFile = { type: "too-large", limit: MAX_BOOK_BYTES };
const cutShort = unreadable(
  "Part of the book did not arrive. Check your connection and open it again.",
);
const notKindle = unreadable(
  "This file is not a Kindle book: it has no MOBI records. It may be damaged or in another format.",
);

/** The body's bytes, stopped as soon as they pass `MAX_BOOK_BYTES`; null past it. */
async function body(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BOOK_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return join(chunks);
}

/**
 * Whether record 0's PalmDOC header names an encryption, read from `bytes`, the book's first
 * bytes: `unknown` when they end before that field, `not-kindle` when they are not a MOBI
 * book's.
 */
function encrypted(bytes: Uint8Array) {
  if (bytes.byteLength < PALM_BYTES) return "not-kindle";
  if (String.fromCharCode(...bytes.subarray(60, 68)) !== "BOOKMOBI")
    return "not-kindle";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = view.getUint32(78);
  if (start + 14 > bytes.byteLength) return "unknown";
  return view.getUint16(start + 12) !== 0;
}

/** The book whole, unless its first record says it is encrypted or it is not a MOBI book. */
function checked(bytes: readonly Uint8Array[]): KindleFile {
  const whole =
    bytes.length === 1 ? (bytes[0] ?? new Uint8Array(0)) : join(bytes);
  const locked = encrypted(whole);
  if (locked === true) return { type: "protected" };
  if (locked !== false) return notKindle;
  return { type: "ready", book: new Blob([whole.slice()]) };
}

function join(parts: readonly Uint8Array[]) {
  const out = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** The book's first bytes, its size and its version, as the counted first request gives them. */
type Head = {
  type: "head";
  bytes: Uint8Array;
  size: number;
  etag: string | null;
};

async function head(
  url: string,
  version: string | null,
): Promise<Head | KindleFile> {
  // No abort signal: this may be a public link's one counted view. Naming the version the page
  // read, it fails (412) before counting one for a book replaced since.
  const headers: Record<string, string> = {
    Range: `bytes=0-${HEAD_BYTES - 1}`,
  };
  if (version !== null) headers["If-Match"] = version;
  const response = await fetch(url, { headers, cache: "no-store" });
  if (response.status === 200) {
    // The server sent it whole: its length after decoding is the book's.
    const bytes = await body(response);
    return bytes === null
      ? tooLarge
      : { type: "head", bytes, size: bytes.byteLength, etag: null };
  }
  if (response.status !== 206) {
    await response.body?.cancel();
    return refusal(response.status);
  }
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(
    response.headers.get("content-range") ?? "",
  );
  if (!range) {
    await response.body?.cancel();
    return cutShort;
  }
  const size = Number(range[2]);
  if (size > MAX_BOOK_BYTES) {
    await response.body?.cancel();
    return tooLarge;
  }
  // Read no further than the range it names, which is no more than was asked for.
  const length = Number(range[1]) + 1;
  if (length > HEAD_BYTES) {
    await response.body?.cancel();
    return cutShort;
  }
  const bytes = await ResponseBytes.read(response, length);
  if (bytes === "too-large" || bytes.byteLength !== length) return cutShort;
  return { type: "head", bytes, size, etag: response.headers.get("etag") };
}

/** First requests still running, by address, so a remounted reader waits for the same one. */
const firsts = new Map<string, Promise<Head | KindleFile>>();

function heads(url: string, version: string | null) {
  const key = `${url}\0${version ?? ""}`;
  const known = firsts.get(key);
  if (known) return known;
  const started = head(url, version);
  firsts.set(key, started);
  void started.then(
    () => firsts.delete(key),
    () => firsts.delete(key),
  );
  return started;
}

async function load(
  url: string,
  signal: AbortSignal,
  version: string | null,
): Promise<KindleFile> {
  const first = await heads(url, version);
  if (first.type !== "head") return first;
  // Refused before the rest is asked for, when the first bytes already say so.
  const locked = encrypted(first.bytes);
  if (locked === "not-kindle") return notKindle;
  if (locked === true) return { type: "protected" };
  if (first.bytes.byteLength >= first.size) return checked([first.bytes]);
  const headers: Record<string, string> = {
    Range: `bytes=${first.bytes.byteLength}-${first.size - 1}`,
  };
  if (first.etag) {
    headers["If-Range"] = first.etag;
    headers["If-Match"] = first.etag;
  }
  const response = await fetch(url, { headers, cache: "no-store", signal });
  if (response.status === 200 || response.status === 412) {
    await response.body?.cancel();
    return unreadable(
      "This book changed while it was open. Open it again to read the new version.",
    );
  }
  if (response.status !== 206) {
    await response.body?.cancel();
    return refusal(response.status);
  }
  const rest = await body(response);
  if (rest === null) return tooLarge;
  if (first.bytes.byteLength + rest.byteLength !== first.size) return cutShort;
  return checked([first.bytes, rest]);
}

/**
 * The book at `url`, as of `version` when the page read one. `signal` stops the request for its
 * rest, as closing the book does.
 */
const open = (
  url: string,
  signal: AbortSignal,
  version: string | null = null,
): Promise<KindleFile> =>
  load(url, signal, version).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return unreadable(
      "The book could not be downloaded, because Nimbus could not reach the server. Check your connection and open it again.",
    );
  });

/**
 * `book`, read whole, opened with Foliate's MOBI reader within the book budget, its fonts
 * inflated by the browser. Past the budget, it rejects with Foliate's `DecodeLimitError`, but
 * MOBI 6 text past `BookBudget.textBytes`, which a real book never reaches, is `too-large`. A
 * combination book is read as Foliate shows it, from its KF8 rendition: when that one, or
 * record 0, says its text is encrypted, it is `protected` before anything is decoded.
 */
const decode = (book: Blob, signal: AbortSignal) =>
  new MOBI({
    signal,
    unzlib: Inflate.zlib,
    limits: {
      recordBytes: BookBudget.recordBytes,
      resourceBytes: BookBudget.resourceBytes,
      totalBytes: BookBudget.totalBytes(book.size),
      textBytes: BookBudget.textBytes,
    },
  })
    .open(book)
    .then(
      (opened) => ({ type: "decoded", book: opened }) as const,
      (error: unknown) => {
        if (error instanceof ProtectedBookError)
          return { type: "protected" } as const;
        if (error instanceof TextTooLargeError)
          return { type: "too-large", limit: error.limit } as const;
        throw error;
      },
    );

export const KindleFile = { open, decode } as const;
