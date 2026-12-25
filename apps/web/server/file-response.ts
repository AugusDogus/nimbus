import type { Readable } from "node:stream";
import { existsSync, type Stats } from "node:fs";
import { lstat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { TRPCError } from "@trpc/server";
import type { Access } from "@nimbus/api/access";
import * as Effect from "effect/Effect";
import {
  check,
  io,
  existing,
  resolve,
  DriveRefusal,
  runDrive,
} from "@nimbus/api/drive-runtime";
import { isFsError } from "@nimbus/api/safe-path";
import { FileKind } from "@/lib/file-kind";
import { DriveFile } from "@nimbus/api/drive-file";
import {
  archiveEntries,
  folderRootEffect,
  type ArchiveAccess,
  type OpenedCheck,
} from "./routes/archive-entries";
import { ContentDisposition } from "./content-disposition";
import { fileETag } from "./file-content";
import { FileVersion } from "./file-version";
import { zipStream } from "./zip-stream";

/**
 * File and folder downloads as web Responses, shared by the download, public
 * link and MCP routes and WebDAV GET, served by Bun.serve.
 */

export function streamBody(stream: Readable) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on("data", (chunk: unknown) => {
        if (chunk instanceof Uint8Array) {
          controller.enqueue(chunk);
          if ((controller.desiredSize ?? 0) <= 0) stream.pause();
        }
      });
      stream.on("end", () => controller.close());
      stream.on("error", (error) => controller.error(error));
    },
    pull() {
      stream.resume();
    },
    cancel() {
      stream.destroy();
    },
  });
}

/**
 * The file to serve and its metadata. A GET opens it without following a
 * symlink swapped in anywhere along its path since `safePath` checked it, and
 * states the open descriptor; a HEAD needs no descriptor.
 */
const openFile = Effect.fn("Download.open")(function* (
  head: boolean,
  requested: string,
) {
  if (head) {
    const target = yield* existing(requested);
    return { handle: null, stats: target.stats, absolute: target.absolute };
  }
  const target = yield* resolve(requested);
  const { handle, stats } = yield* io("open download", () =>
    DriveFile.openForReading(target.absolute),
  );
  return { handle, stats, absolute: target.absolute };
});

// Link and device grants carry their own refusal text. Keep it when crossing into Effect.
const permit = (access: Pick<Access, "require">, requested: string) =>
  check("authorize download", () => access.require(requested, "read")).pipe(
    Effect.mapError((error) =>
      error.cause instanceof TRPCError && error.cause.code === "FORBIDDEN"
        ? new DriveRefusal({ code: "FORBIDDEN", message: error.cause.message })
        : error,
    ),
  );

/**
 * How long a zero-copy download keeps its descriptor open after the response
 * is handed to the server. Bun opens its own copy through `/proc/self/fd` as
 * it renders the response, in the same turn of the event loop as the handler
 * returns (measured: before the next `setImmediate`); the hold covers that
 * with a wide margin, so the number cannot be reused for another file before
 * Bun has opened it. Bun reports neither when it opened the copy nor when the
 * response finished, so the hold is a fixed time.
 */
const descriptorHoldMs = 1_000;

/** Zero-copy downloads holding a descriptor at once. Beyond this, downloads stream. */
export const maxHeldDescriptors = 512;
/** Slots taken, including ones whose path check is still running. */
let heldDescriptors = 0;
/** Closes one held descriptor early; each removes itself once run. */
const holds = new Set<() => Promise<void>>();

/** Descriptors held by zero-copy downloads right now. */
export const heldDescriptorCount = () => holds.size;

/** Close every held descriptor now, as the hold timers would, so tests need not wait. */
export async function releaseHeldDescriptorsForTest() {
  await Promise.all([...holds].map((release) => release()));
}

/** Files up to this size are read into memory and their descriptor closed at once. */
const bufferedBytes = 64 * 1024;

/** Linux exposes every open descriptor as a path that opens the same file. */
const descriptorPaths = existsSync("/proc/self/fd");

/**
 * Serve a file, or one byte range of it. The file is opened once, without
 * following a symlink, and the headers describe that open file.
 *
 * When the path still names the opened file, unchanged, the server sends it
 * zero-copy: the body is the open descriptor's `/proc/self/fd` path, so the
 * kernel copies bytes with sendfile and a file renamed over this one is never
 * sent instead. Measured: 4 concurrent 1 GB downloads at 10.9 GB/s instead of
 * 3.6. Otherwise, or where descriptor paths do not exist, the bytes stream
 * from the open descriptor in 1 MiB reads. Either way a replaced file is
 * served whole, as the version the headers describe.
 */
export const serveFileEffect = Effect.fn("Download.serveFile")(function* (
  request: Request,
  requested: string,
  access: Pick<Access, "require">,
  inline: boolean = false,
  body: (version: FileVersion) => ServedBody = () => "fast",
  validators: Validators = {},
) {
  yield* permit(access, requested);
  const opened = yield* openFile(request.method === "HEAD", requested);
  const response = yield* io("send file", () =>
    respond(request, opened, inline, body, validators),
  );
  if (!versions.has(response))
    versions.set(response, FileVersion.of(opened.stats));
  return response;
}, Effect.uninterruptible);

export const serveFile = (...args: Parameters<typeof serveFileEffect>) =>
  runDrive(serveFileEffect(...args));

/**
 * How a body larger than `bufferedBytes` is sent. `fast` goes zero-copy where it can. `confirmed`
 * streams from the open descriptor and confirms the file's version after reading each chunk and
 * before sending it, ending the body as failed when it changed: a write moves the modification
 * time before it changes a byte, so every byte sent belongs to the version `servedVersion`
 * names. For a response that may go uncounted on a proof of that version: `serveFile` asks
 * `body` with the version it opened, so the choice rests on the file actually sent. Smaller
 * bodies are always read whole and confirmed once.
 */
export type ServedBody = "fast" | "confirmed";

/**
 * The version of the file `response` serves, for responses from `serveFile`, or null when it
 * changed while it was read, so nothing may treat the bytes as that version.
 */
export const servedVersion = (response: Response): FileVersion | null =>
  versions.get(response) ?? null;

/** Each `serveFile` response's file version, read from the same open file as its bytes. */
const versions = new WeakMap<Response, FileVersion | null>();

/** Overrides of a file response's validators: its ETag, from the file's stats, and caching. */
export type Validators = {
  etag?: (stats: Stats) => string;
  cacheControl?: string;
};

async function respond(
  request: Request,
  opened: Effect.Success<ReturnType<typeof openFile>>,
  inline: boolean,
  body: (version: FileVersion) => ServedBody,
  validators: Validators,
) {
  const { handle, stats, absolute } = opened;
  try {
    if (!stats.isFile())
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Choose a file to download.",
      });
    const filename = path.basename(absolute);
    const response = fileResponse(request, absolute, stats, inline, filename, {
      etag: validators.etag?.(stats),
      cacheControl: validators.cacheControl,
      kind: inline ? await servedKind(filename, handle, stats) : undefined,
    });
    if (response.kind === "headers-only") {
      await handle?.close();
      return new Response(null, response.init);
    }
    if (!handle || response.length === 0) {
      await handle?.close();
      return new Response(null, response.init);
    }
    if (response.length <= bufferedBytes) {
      const bytes = new Uint8Array(response.length);
      let read = 0;
      while (read < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          read,
          bytes.length - read,
          response.start + read,
        );
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      // Rewritten in place since it was stated: the bytes are not the version the headers name.
      const unchanged =
        FileVersion.of(await handle.stat()) === FileVersion.of(stats);
      await handle.close();
      // Shortened in place since it was opened: send what remains, with that length.
      const headers = new Headers(response.init.headers);
      headers.set("Content-Length", String(read));
      if (response.init.status === 206 && read > 0)
        headers.set(
          "Content-Range",
          `bytes ${response.start}-${response.start + read - 1}/${stats.size}`,
        );
      const served = new Response(bytes.subarray(0, read), {
        status: response.init.status,
        headers,
      });
      versions.set(served, unchanged ? FileVersion.of(stats) : null);
      return served;
    }
    if (body(FileVersion.of(stats)) === "confirmed")
      return new Response(
        confirmedBody(handle, stats, response.start, response.end),
        response.init,
      );
    if (heldDescriptors < maxHeldDescriptors) {
      // The slot is taken before the check awaits, so concurrent downloads cannot all pass it.
      heldDescriptors++;
      if (await stillNamed(absolute, stats))
        return new Response(
          held(handle, response.start, response.end),
          response.init,
        );
      heldDescriptors--;
    }
    const stream = handle.createReadStream({
      start: response.start,
      end: response.end,
      highWaterMark: 1 << 20,
    });
    return new Response(streamBody(stream), response.init);
  } catch (error) {
    await handle?.close();
    throw error;
  }
}

/**
 * What else a confirmed body checks before each chunk, for responses whose right to be sent can
 * end while they are sent: `allowed` returns why the rest may not go out, or null, and `done`
 * runs once when the body ends, however it ends.
 */
export type BodyWatch = {
  allowed: () => string | null | Promise<string | null>;
  done: () => void;
};

/**
 * Bytes `start` to `end` of the open file, sent zero-copy from its descriptor, which stays open
 * for `descriptorHoldMs` and is then closed. The caller took a held-descriptor slot.
 */
function held(handle: FileHandle, start: number, end: number) {
  const body = Bun.file(`/proc/self/fd/${handle.fd}`).slice(start, end + 1);
  const release = async () => {
    if (!holds.delete(release)) return;
    clearTimeout(timer);
    heldDescriptors--;
    await handle.close();
  };
  // Unreferenced: an open hold never keeps the process alive on its own.
  const timer = setTimeout(() => void release(), descriptorHoldMs);
  timer.unref();
  holds.add(release);
  return body;
}

/** Bytes `start` to `end` of the open file, each chunk confirmed as version `stats` before it is sent. */
function confirmedBody(
  handle: FileHandle,
  stats: Stats,
  start: number,
  end: number,
  watch: BodyWatch = { allowed: () => null, done: () => undefined },
) {
  const version = FileVersion.of(stats);
  let position = start;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    watch.done();
    await handle.close();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const length = Math.min(1 << 20, end + 1 - position);
        if (length <= 0) {
          await close();
          controller.close();
          return;
        }
        const refused = await watch.allowed();
        if (refused !== null) throw new Error(refused);
        const chunk = new Uint8Array(length);
        const { bytesRead } = await handle.read(chunk, 0, length, position);
        if (bytesRead === 0 || FileVersion.of(await handle.stat()) !== version)
          throw new Error(
            "The file changed while it was being sent, so the transfer was stopped. The bytes already sent belong to the version first served; download it again for the current one.",
          );
        position += bytesRead;
        controller.enqueue(chunk.subarray(0, bytesRead));
      } catch (error) {
        await close().catch(() => undefined);
        controller.error(error);
      }
    },
    cancel: close,
  });
}

/** What `serveOpened` did: served the file, or found it changed before any byte was sent. */
export type OpenedResponse =
  | { kind: "served"; response: Response }
  | { kind: "changed" }
  /** `watch` refused before any byte was sent, for this reason. */
  | { kind: "refused"; reason: string };

/**
 * Serve an already opened and checked regular file, or one byte range of it, inline as
 * `filename`, for callers that opened it themselves (see LibraryAccess.open). The handle is
 * always closed.
 *
 * A range (and with `whole: "exact"` a whole file) is answered in full, zero-copy from this
 * descriptor with an exact `Content-Length`,
 * after the file's version and `watch` are checked one last time. Once handed off, such an
 * answer cannot be stopped: Bun 1.4.4 sends a body it can stop only in chunks, without
 * `Content-Length`, which media players refuse for ranges. A request without a range streams
 * in confirmed mode instead, checking the version and `watch` before each chunk, so it ends as
 * failed when either changes. Small files are read whole and checked once.
 */
export async function serveOpened(
  request: Request,
  opened: { handle: FileHandle; stats: Stats },
  options: {
    filename: string;
    etag: string;
    cacheControl: string;
    /**
     * How an answer without a range goes out: `exact`, zero-copy with its exact length like a
     * range, as a document viewer wants; `stream`, in checked chunks that can be stopped.
     */
    whole?: "exact" | "stream";
    watch?: BodyWatch;
  },
): Promise<OpenedResponse> {
  const { handle, stats } = opened;
  const watch = options.watch ?? {
    allowed: () => null,
    done: () => undefined,
  };
  let handedOff = false;
  try {
    const response = fileResponse(
      request,
      options.filename,
      stats,
      true,
      options.filename,
      {
        etag: options.etag,
        cacheControl: options.cacheControl,
        kind: await servedKind(options.filename, handle, stats),
      },
    );
    if (
      response.kind === "headers-only" ||
      request.method === "HEAD" ||
      response.length === 0
    )
      return { kind: "served", response: new Response(null, response.init) };
    const exact = response.init.status === 206 || options.whole === "exact";
    if (
      exact &&
      response.length > bufferedBytes &&
      descriptorPaths &&
      heldDescriptors < maxHeldDescriptors
    ) {
      // The last checks before the answer is handed off.
      if (FileVersion.of(await handle.stat()) !== FileVersion.of(stats))
        return { kind: "changed" };
      const refused = await watch.allowed();
      if (refused !== null) return { kind: "refused", reason: refused };
      heldDescriptors++;
      handedOff = true;
      watch.done();
      return {
        kind: "served",
        response: new Response(
          held(handle, response.start, response.end),
          response.init,
        ),
      };
    }
    if (response.length <= bufferedBytes) {
      const bytes = new Uint8Array(response.length);
      let read = 0;
      while (read < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          read,
          bytes.length - read,
          response.start + read,
        );
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (
        read !== bytes.length ||
        FileVersion.of(await handle.stat()) !== FileVersion.of(stats)
      )
        return { kind: "changed" };
      const refused = await watch.allowed();
      if (refused !== null) return { kind: "refused", reason: refused };
      return {
        kind: "served",
        response: new Response(bytes, response.init),
      };
    }
    handedOff = true;
    return {
      kind: "served",
      response: new Response(
        confirmedBody(handle, stats, response.start, response.end, watch),
        response.init,
      ),
    };
  } finally {
    if (!handedOff) {
      watch.done();
      await handle.close();
    }
  }
}

/**
 * Serve a file that Nimbus never changes once it is written, such as a version
 * payload, or one byte range of it, as the attachment `filename`. Nothing
 * replaces it in place, so it goes out zero-copy from its path.
 */
export async function serveStoredFile(
  request: Request,
  absolute: string,
  filename: string,
) {
  const stats = await lstat(absolute).catch((error: unknown) => {
    if (isFsError(error, "ENOENT"))
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "That version no longer exists. Refresh the version list.",
      });
    throw error;
  });
  if (!stats.isFile())
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "That version no longer exists. Refresh the version list.",
    });
  const response = fileResponse(request, absolute, stats, false, filename);
  if (response.kind === "headers-only" || response.length === 0)
    return new Response(null, response.init);
  return new Response(
    Bun.file(absolute).slice(response.start, response.end + 1),
    response.init,
  );
}

/**
 * Whether `absolute` still names the file the headers were built from: the
 * same device and inode, with the same size and modification and change
 * times. A replacement, truncation or write since then fails the check, and
 * the download streams from the open descriptor instead.
 */
export async function stillNamed(absolute: string, described: Stats) {
  if (!descriptorPaths) return false;
  const named = await lstat(absolute).catch(() => null);
  return (
    named !== null &&
    named.dev === described.dev &&
    named.ino === described.ino &&
    named.size === described.size &&
    named.mtimeMs === described.mtimeMs &&
    named.ctimeMs === described.ctimeMs
  );
}

type FileResponse =
  | { kind: "headers-only"; init: ResponseInit }
  | {
      kind: "body";
      init: ResponseInit;
      start: number;
      end: number;
      length: number;
    };

/** Entity tags listed in an If-Match or If-None-Match header. */
const listedTags = (header: string) =>
  header.split(",").map((tag) => tag.trim());
const weak = (tag: string) => tag.replace(/^W\//, "");

/**
 * The precondition status for a GET or HEAD (RFC 9110, section 13.2.2), or null to serve it.
 * Last-Modified has whole seconds, so dates compare against the modification time's second.
 */
function precondition(request: Request, etag: string, stats: Stats) {
  const modified = Math.floor(stats.mtimeMs / 1000) * 1000;
  const date = (name: string) => {
    const value = Date.parse(request.headers.get(name) ?? "");
    return Number.isFinite(value) ? value : null;
  };
  const ifMatch = request.headers.get("if-match");
  if (ifMatch !== null) {
    const tags = listedTags(ifMatch);
    // Strong comparison: a weak tag never matches.
    if (!tags.includes("*") && !tags.includes(etag)) return 412;
  } else {
    const since = date("if-unmodified-since");
    if (since !== null && modified > since) return 412;
  }
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    const tags = listedTags(ifNoneMatch);
    if (tags.includes("*") || tags.some((tag) => weak(tag) === etag))
      return 304;
  } else {
    const since = date("if-modified-since");
    if (since !== null && modified <= since) return 304;
  }
  return null;
}

/**
 * The single byte range to send, "unsatisfiable", or null to send the whole file. Ranges this
 * server does not serve (several ranges, an unknown unit, malformed or inverted ones) are
 * ignored, as RFC 9110 section 14.2 allows, so the client gets the whole file.
 */
function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix)) return null;
    if (suffix === 0 || size === 0) return "unsatisfiable" as const;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(last)) return null;
  if (match[2] && last < start) return null;
  if (start >= size) return "unsatisfiable" as const;
  return { start, end: Math.min(last, size - 1) };
}

/**
 * What an inline response serves the file as: what its name says, or, when the name says
 * nothing, what its first bytes are (see FileKind.sniff). A HEAD opens nothing, so it serves
 * such a file as bytes.
 */
async function servedKind(
  filename: string,
  handle: FileHandle | null,
  stats: Stats,
) {
  const kind = FileKind.of(filename);
  if (kind.type !== "unknown" || !handle) return kind;
  const head = new Uint8Array(Math.min(FileKind.sniffBytes, stats.size));
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  return FileKind.sniff(kind, head.subarray(0, bytesRead));
}

/** Status and headers for a file response, honouring preconditions and a single byte range. */
function fileResponse(
  request: Request,
  absolute: string,
  stats: Stats,
  inline: boolean,
  filename = path.basename(absolute),
  {
    etag = fileETag(stats),
    cacheControl = "private, no-store",
    kind = FileKind.of(filename),
  }: {
    etag?: string | undefined;
    cacheControl?: string | undefined;
    kind?: FileKind | undefined;
  } = {},
): FileResponse {
  const contentType = FileKind.previewContentType(kind);
  const validators = {
    ETag: etag,
    "Last-Modified": stats.mtime.toUTCString(),
    "Cache-Control": cacheControl,
  };
  const failed = precondition(request, etag, stats);
  if (failed !== null)
    return {
      kind: "headers-only",
      init: { status: failed, headers: validators },
    };
  const headers = new Headers({
    "Content-Type": inline ? contentType : "application/octet-stream",
    "Content-Disposition": ContentDisposition.header(
      inline && contentType !== "application/octet-stream"
        ? "inline"
        : "attachment",
      filename,
    ),
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    ...validators,
  });
  let start = 0;
  let end = stats.size - 1;
  let status = 200;
  const rangeHeader = request.headers.get("range");
  const ifRange = request.headers.get("if-range");
  const rangeMatches =
    !ifRange ||
    ifRange === etag ||
    // A date must match exactly (RFC 9110, section 13.1.5): a replacement can be older.
    Date.parse(ifRange) === Math.floor(stats.mtimeMs / 1000) * 1000;
  const range =
    rangeHeader && rangeMatches ? byteRange(rangeHeader, stats.size) : null;
  if (range === "unsatisfiable")
    return {
      kind: "headers-only",
      init: {
        status: 416,
        headers: {
          "Content-Range": `bytes */${stats.size}`,
          ETag: etag,
          "Cache-Control": cacheControl,
        },
      },
    };
  if (range) {
    ({ start, end } = range);
    status = 206;
    headers.set("Content-Range", `bytes ${start}-${end}/${stats.size}`);
  }
  const length = Math.max(0, end - start + 1);
  headers.set("Content-Length", String(length));
  return { kind: "body", init: { status, headers }, start, end, length };
}

/**
 * Download a folder as a ZIP of its readable contents, checking `access` again before each
 * member and once it is open, as `opened` says (see ArchiveAccess and OpenedCheck).
 */
export const serveZipEffect = Effect.fn("Download.serveZip")(function* (
  requested: string,
  access: ArchiveAccess,
  head: boolean = false,
  opened: OpenedCheck = "cached",
) {
  const current = yield* io("read archive access", access);
  yield* permit(current, requested);
  const roots = yield* folderRootEffect(requested);
  const headers = {
    "Content-Type": "application/zip",
    "Content-Disposition": ContentDisposition.header(
      "attachment",
      `${path.basename(requested) || "drive"}.zip`,
    ),
    "Cache-Control": "private, no-store",
  };
  if (head) return new Response(null, { headers });
  return new Response(
    zipStream(
      archiveEntries(roots, access, { opened }),
      null,
      `the folder ${requested}`,
    ),
    { headers },
  );
});

export const serveZip = (...args: Parameters<typeof serveZipEffect>) =>
  runDrive(serveZipEffect(...args));
