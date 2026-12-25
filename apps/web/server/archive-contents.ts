import { existsSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { availableParallelism } from "node:os";
import type { ArchiveFormat } from "@/lib/file-kind";
import {
  FileInspection,
  type ArchiveItem,
  type ArchiveListing,
} from "@/lib/file-inspection";
import { FileSignature, type SignatureId } from "@/lib/file-signature";
import { FileVersion } from "./file-version";
import * as Effect from "effect/Effect";
import { io, DriveFailure } from "@nimbus/api/drive-runtime";
import { makeLimiter } from "./implementation/preview-jobs";
import { previewPromise } from "./preview-runtime";

/** The file a file compressed on its own holds, as its header names it. */
export type CompressedFile = Extract<ArchiveListing, { type: "compressed" }>;

/**
 * What an archive holds, read on the server: its entries, listed by bsdtar (libarchive) in a
 * bounded process, or for a file compressed on its own, the name and size its header gives.
 * Archives are hostile: a listing stops at `maxEntries`, `maxNameBytes` of names or `listMs`,
 * whichever comes first, and says so; an entry read out stops past `maxEntryBytes`.
 */

/** Thrown when bsdtar or bsdcat is not installed, so archives cannot be read at all. */
export class ArchiveToolUnavailable extends Error {
  override name = "ArchiveToolUnavailable";
}

/** The file was written while it was read, so the answer may mix two versions. */
export class ArchiveChanged extends Error {
  override name = "ArchiveChanged";
}

/** An entry larger than `maxEntryBytes`, or one that is not a file the archive holds. */
export class ArchiveEntryRefused extends Error {
  override name = "ArchiveEntryRefused";
}

/** bsdtar failed on the archive, ran out of time, or the request left. */
export class ArchiveReadFailed extends Error {
  override name = "ArchiveReadFailed";
}

/** The program refused the archive or found no such entry, and wrote nothing. */
class ArchiveNothingRead extends ArchiveReadFailed {}

const maxEntries = 20_000;
/** Entries' names, in UTF-8 bytes, a listing keeps in all before it stops. */
const maxNameBytes = 4 * 1024 * 1024;
const listMs = 15_000;
const { maxEntryBytes } = FileInspection;
const entryMs = 30_000;
/** A line of bsdtar's listing longer than this is not a name anyone can read; it is skipped. */
const maxLineBytes = 64 * 1024;

/** Formats bsdtar reads entries of: containers, and compressed tarballs. */
const listable: ReadonlySet<SignatureId> = new Set([
  "zip",
  "7z",
  "rar",
  "cab",
  "tar",
  "iso9660",
  "gzip",
  "xz",
  "zstd",
  "bzip2",
  "lz4",
]);

/** Formats of a file compressed on its own, read by their own header. */
const singleFile: Partial<Record<ArchiveFormat, SignatureId>> = {
  gzip: "gzip",
  zstd: "zstd",
  xz: "xz",
  bzip2: "bzip2",
};

const descriptorPaths = existsSync("/proc/self/fd");

/** bsdtar lists and extracts containers; bsdcat decompresses a file compressed on its own. */
type Program = "bsdtar" | "bsdcat";

const installed = (program: Program = "bsdtar") => {
  const found = Bun.which(program);
  return found && Bun.which("prlimit") && descriptorPaths ? found : null;
};

const tool = (program: Program) => {
  const found = installed(program);
  if (!found)
    throw new ArchiveToolUnavailable(
      `This server cannot read archives: ${program} (libarchive-tools) or prlimit (util-linux) is not installed, or /proc is not mounted. The Docker image includes them. Download the archive to open it instead.`,
    );
  return found;
};

// A listing reads a whole compressed tarball; two at once leave the rest of the server room.
const limit = makeLimiter(
  Math.max(1, Math.min(2, Math.floor(availableParallelism() / 4))),
  16,
  "Nimbus is reading many archives right now. Try again in a moment.",
);

/** An archive opened once; everything read comes from this descriptor. */
export type OpenedArchive = {
  handle: Pick<FileHandle, "fd" | "read" | "stat">;
  stats: { size: number; mtimeMs: number; ctimeMs: number };
};

const readAt = Effect.fn("Archive.readAt")(function* (
  file: OpenedArchive,
  position: number,
  length: number,
) {
  const buffer = new Uint8Array(
    Math.max(0, Math.min(length, file.stats.size - position)),
  );
  if (buffer.length === 0) return buffer;
  const { bytesRead } = yield* io("read archive header", () =>
    file.handle.read(buffer, 0, buffer.length, position),
  );
  return buffer.subarray(0, bytesRead);
});

/** Refuse an answer read from a file written meanwhile. */
const unchanged = Effect.fn("Archive.unchanged")(function* (
  file: OpenedArchive,
) {
  if (
    FileVersion.of(file.stats) !==
    FileVersion.of(
      yield* io("verify archive version", () => file.handle.stat()),
    )
  )
    return yield* new DriveFailure({
      operation: "verify archive version",
      cause: new ArchiveChanged(
        "The archive changed while it was read. Reload to see the current version.",
      ),
    });
});

/** mtree escapes bytes outside a safe set as `\ooo`; names are UTF-8 under C.UTF-8. */
function unescape(name: string) {
  if (!name.includes("\\")) return name;
  const bytes: number[] = [];
  for (let index = 0; index < name.length; index++) {
    const octal = /^\\([0-7]{3})/.exec(name.slice(index, index + 4));
    if (octal?.[1]) {
      bytes.push(Number.parseInt(octal[1], 8) & 0xff);
      index += 3;
    } else bytes.push(...new TextEncoder().encode(name.charAt(index)));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * One line of `bsdtar --format mtree` output, or null for a comment, the archive's own `.`,
 * or anything else that is not an entry. libarchive writes the nanoseconds of `time=` without
 * padding them, so the part after the dot is a count of nanoseconds, not a fraction.
 */
function parseLine(line: string): ArchiveItem | null {
  if (line === "" || line.startsWith("#") || line.startsWith("/")) return null;
  const [rawName = "", ...fields] = line.split(" ");
  const name = unescape(rawName).replace(/^\.\//, "").replace(/\/+$/, "");
  if (name === "" || name === ".") return null;
  const values = new Map(
    fields.flatMap((field) => {
      const equals = field.indexOf("=");
      return equals > 0
        ? [[field.slice(0, equals), field.slice(equals + 1)] as const]
        : [];
    }),
  );
  const kind = values.get("type");
  const type =
    kind === "file"
      ? "file"
      : kind === "dir"
        ? "dir"
        : kind === "link"
          ? "link"
          : null;
  if (type === null) return null;
  const size = Number(values.get("size"));
  const time = /^(\d+)(?:\.(\d+))?$/.exec(values.get("time") ?? "");
  return {
    name,
    type,
    size: type === "file" && Number.isSafeInteger(size) ? size : null,
    mtime: time
      ? Number(time[1]) * 1000 + Math.floor(Number(time[2] ?? "0") / 1e6)
      : null,
  };
}

type Run =
  | { outcome: "exited"; code: number }
  | { outcome: "stopped" }
  | { outcome: "timeout" };

/**
 * The arguments of a run, given the path of the archive's descriptor. Built as a function, not
 * a template, so a name read from an archive is passed exactly as it is.
 */
type Args = (source: string) => readonly string[];

/**
 * bsdtar or bsdcat under prlimit, reading the archive through this process's descriptor so a
 * file renamed over the path is never read. `onChunk` sees stdout as it comes and may stop the
 * run.
 */
async function run(
  file: OpenedArchive,
  program: Program,
  args: Args,
  limits: { timeoutMs: number; cpuSeconds: number },
  signal: AbortSignal,
  onChunk: (chunk: Uint8Array) => "more" | "stop",
): Promise<Run> {
  const source = `/proc/${process.pid}/fd/${file.handle.fd}`;
  const child = Bun.spawn(
    [
      "prlimit",
      `--as=${1024 * 1024 * 1024}`,
      `--cpu=${limits.cpuSeconds}`,
      "--core=0",
      "--nofile=64",
      "--fsize=0",
      "--",
      tool(program),
      ...args(source),
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: limits.timeoutMs,
      killSignal: "SIGKILL",
      signal,
      // Names are converted to UTF-8, whatever the archive's own encoding.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    },
  );
  const reader = child.stdout.getReader();
  let stopped = false;
  for (let read = await reader.read(); !read.done; read = await reader.read())
    if (onChunk(read.value) === "stop") {
      stopped = true;
      child.kill("SIGKILL");
      await reader.cancel();
      break;
    }
  const code = await child.exited;
  if (signal.aborted) throw signal.reason;
  if (stopped) return { outcome: "stopped" };
  if (child.signalCode === "SIGKILL") return { outcome: "timeout" };
  if (child.signalCode !== null)
    throw new ArchiveReadFailed(`${program} ended with ${child.signalCode}.`);
  return { outcome: "exited", code };
}

/**
 * The entries of listing lines, kept up to `limits.entries` of them and `limits.nameBytes` of
 * their names in all; full once one more was refused.
 */
function collector(limits: { entries: number; nameBytes: number }) {
  const entries: ArchiveItem[] = [];
  let nameBytes = 0;
  let full = false;
  return {
    entries,
    full: () => full,
    take(line: string) {
      if (full || line.length > maxLineBytes) return;
      const item = parseLine(line);
      if (!item) return;
      const bytes = Buffer.byteLength(item.name);
      if (
        entries.length >= limits.entries ||
        nameBytes + bytes > limits.nameBytes
      )
        full = true;
      else {
        entries.push(item);
        nameBytes += bytes;
      }
    },
  };
}

const listEntries = Effect.fn("Archive.listEntries")(function* (
  file: OpenedArchive,
  signal: AbortSignal,
) {
  const { entries, full, take } = collector({
    entries: maxEntries,
    nameBytes: maxNameBytes,
  });
  const decoder = new TextDecoder();
  let pending = "";
  const result = yield* limit(
    io("run archive reader", () =>
      run(
        file,
        "bsdtar",
        (source) => [
          "-cf",
          "-",
          "--format",
          "mtree",
          "--options",
          "!all,type,size,time",
          `@${source}`,
        ],
        { timeoutMs: listMs, cpuSeconds: 10 },
        signal,
        (chunk) => {
          const lines = (
            pending + decoder.decode(chunk, { stream: true })
          ).split("\n");
          pending = lines.pop() ?? "";
          if (pending.length > maxLineBytes) pending = "";
          for (const line of lines) take(line);
          return full() ? "stop" : "more";
        },
      ),
    ),
    signal,
  );
  if (result.outcome === "exited") {
    // bsdtar prints what it read before an error; an archive cut short lists that much.
    if (result.code !== 0 && entries.length === 0)
      return yield* new DriveFailure({
        operation: "read archive",
        cause: new ArchiveReadFailed(`bsdtar exited with code ${result.code}.`),
      });
    take(pending + decoder.decode());
  }
  yield* unchanged(file);
  return {
    type: "entries" as const,
    entries,
    truncated:
      result.outcome === "stopped"
        ? ("entries" as const)
        : result.outcome === "timeout"
          ? ("time" as const)
          : result.code !== 0
            ? ("damaged" as const)
            : null,
  };
});

const withoutExtension = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

/** The name a gzip header records (Latin-1, zero-terminated), when its FNAME flag is set. */
function gzipName(head: Uint8Array) {
  const flags = head[3] ?? 0;
  if ((flags & 0x08) === 0) return null;
  let offset = 10;
  if (flags & 0x04) offset += 2 + (head[10] ?? 0) + (head[11] ?? 0) * 256;
  const end = head.indexOf(0, offset);
  if (end < 0) return null;
  const name = new TextDecoder("latin1").decode(head.subarray(offset, end));
  // Only the base name: a header is free to claim any path.
  return name.split(/[/\\]/).pop() || null;
}

/** A zstd frame's content size, from its header, when the frame records one. */
function zstdSize(head: Uint8Array) {
  const descriptor = head[4];
  if (descriptor === undefined) return null;
  const sizeFlag = descriptor >> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
  const bytes = [singleSegment ? 1 : 0, 2, 4, 8][sizeFlag] ?? 0;
  if (bytes === 0) return null;
  const offset = 5 + (singleSegment ? 0 : 1) + dictionaryBytes;
  if (head.length < offset + bytes) return null;
  const view = new DataView(head.buffer, head.byteOffset + offset, bytes);
  if (bytes === 1) return view.getUint8(0);
  if (bytes === 2) return view.getUint16(0, true) + 256;
  if (bytes === 4) return view.getUint32(0, true);
  const size = view.getBigUint64(0, true);
  return size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(size) : null;
}

/** A variable-length integer of the xz index, and the offset after it. */
function xzNumber(bytes: Uint8Array, start: number) {
  let value = 0;
  for (let index = 0; index < 9; index++) {
    const byte = bytes[start + index];
    if (byte === undefined) return null;
    value += (byte & 0x7f) * 2 ** (7 * index);
    if ((byte & 0x80) === 0) return { value, next: start + index + 1 };
  }
  return null;
}

/** xz's stream header and footer, each this many bytes. */
const xzFrameBytes = 12;

/**
 * The decompressed size of an xz stream, summed from the index its footer points to. The index
 * is read only when it fits between the stream's header and footer, and in a slot: it can be
 * 16 MiB.
 */
const xzSize = Effect.fn("Archive.xzSize")(function* (
  file: OpenedArchive,
  signal: AbortSignal,
) {
  const { size } = file.stats;
  const footer = yield* readAt(file, size - xzFrameBytes, xzFrameBytes);
  if (
    footer.length !== xzFrameBytes ||
    footer[10] !== 0x59 ||
    footer[11] !== 0x5a
  )
    return null;
  const indexBytes =
    (new DataView(footer.buffer, footer.byteOffset + 4, 4).getUint32(0, true) +
      1) *
    4;
  if (indexBytes > size - 2 * xzFrameBytes) return null;
  const index = yield* limit(
    readAt(file, size - xzFrameBytes - indexBytes, indexBytes),
    signal,
  );
  if (index[0] !== 0x00) return null;
  const records = xzNumber(index, 1);
  if (!records) return null;
  let total = 0;
  let offset = records.next;
  for (let record = 0; record < records.value; record++) {
    const unpadded = xzNumber(index, offset);
    const uncompressed = unpadded && xzNumber(index, unpadded.next);
    if (!uncompressed) return null;
    total += uncompressed.value;
    offset = uncompressed.next;
  }
  return Number.isSafeInteger(total) ? total : null;
});

/** The name and size a file compressed on its own records, without decompressing it. */
const compressedInfo = Effect.fn("Archive.compressedInfo")(function* (
  file: OpenedArchive,
  name: string,
  signature: SignatureId,
  head: Uint8Array,
  signal: AbortSignal,
): Effect.fn.Return<CompressedFile, DriveFailure> {
  const inner = withoutExtension(name);
  if (signature === "gzip") {
    const trailer = yield* readAt(file, file.stats.size - 4, 4);
    // The size is kept modulo 4 GiB; a file whose compressed size passes that cannot say.
    const last =
      trailer.length === 4 && file.stats.size < 2 ** 32
        ? new DataView(trailer.buffer, trailer.byteOffset, 4).getUint32(0, true)
        : null;
    // It covers only the last of the members a file may join, as bgzip's does. Compression
    // adds a header and a few bytes per block, so a larger file holds more than that one.
    const size =
      last !== null && last + last / 1000 + 1024 >= file.stats.size
        ? last
        : null;
    return { type: "compressed", name: gzipName(head) ?? inner, size };
  }
  if (signature === "zstd")
    return { type: "compressed", name: inner, size: zstdSize(head) };
  if (signature === "xz")
    return {
      type: "compressed",
      name: inner,
      size: yield* xzSize(file, signal),
    };
  // bzip2 records no size.
  return { type: "compressed", name: inner, size: null };
});

/**
 * The name and size of the file that `file`, named `name`, holds when it is one file compressed
 * on its own, as its format says and its bytes confirm; null for anything else. Reads headers,
 * and an xz index in a slot.
 */
const single = Effect.fn("Archive.single")(function* (
  file: OpenedArchive,
  name: string,
  format: ArchiveFormat,
  signal: AbortSignal,
) {
  const head = yield* readAt(file, 0, FileSignature.headBytes);
  const signature = FileSignature.identify(head, name).id;
  if (singleFile[format] !== signature) return null;
  const info = yield* compressedInfo(file, name, signature, head, signal);
  yield* unchanged(file);
  return info;
});

/**
 * The contents of the archive `file`, named `name`, of format `format`. The bytes decide
 * whether bsdtar runs at all: only a file whose signature is an archive format it reads is
 * passed to it. Callers check access first: a listing takes a slot.
 */
const list = Effect.fn("Archive.list")(function* (
  file: OpenedArchive,
  name: string,
  format: ArchiveFormat,
  signal: AbortSignal,
): Effect.fn.Return<ArchiveListing, DriveFailure> {
  const compressed = yield* single(file, name, format, signal);
  if (compressed !== null) return compressed;
  const head = yield* readAt(file, 0, FileSignature.headBytes);
  if (!listable.has(FileSignature.identify(head, name).id))
    return { type: "unreadable" };
  return yield* listEntries(file, signal).pipe(
    Effect.catch((error) =>
      signal.aborted ||
      error.cause instanceof ArchiveChanged ||
      error.cause instanceof ArchiveToolUnavailable
        ? error
        : Effect.succeed({ type: "unreadable" } as const),
    ),
  );
});

/** bsdtar's include patterns are globs; every character of a real name matches only itself. */
const literalPattern = (name: string) => name.replace(/[\\*?[\]]/g, "\\$&");

/**
 * What was read out of an archive: all of a file, or with `complete` false, its first bytes,
 * when the reader asked for no more and more followed.
 */
export type Extracted = { bytes: Buffer; complete: boolean };

/**
 * The output of `program` run on the archive: refused past `maxEntryBytes` whatever the archive
 * claims its size is, or with `firstBytes`, cut there and the program stopped.
 */
const extract = Effect.fn("Archive.extract")(function* (
  file: OpenedArchive,
  program: Program,
  args: Args,
  signal: AbortSignal,
  firstBytes: number | null,
): Effect.fn.Return<Extracted, DriveFailure> {
  const cap = firstBytes ?? maxEntryBytes;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let more = false;
  const result = yield* limit(
    io("run archive reader", () =>
      run(
        file,
        program,
        args,
        { timeoutMs: entryMs, cpuSeconds: 20 },
        signal,
        (chunk) => {
          if (chunk.byteLength > cap - size) {
            chunks.push(chunk.subarray(0, cap - size));
            size = cap;
            more = true;
            return "stop";
          }
          chunks.push(chunk);
          size += chunk.byteLength;
          return "more";
        },
      ),
    ),
    signal,
  );
  if (result.outcome === "stopped" && firstBytes === null)
    return yield* new DriveFailure({
      operation: "read archive",
      cause: new ArchiveEntryRefused(
        `This file is larger than ${maxEntryBytes / 1024 / 1024} MB once extracted. Download the whole archive to open it.`,
      ),
    });
  if (result.outcome === "timeout")
    return yield* new DriveFailure({
      operation: "read archive",
      cause: new ArchiveReadFailed(
        `${program} did not extract the file within ${entryMs} ms.`,
      ),
    });
  if (result.outcome === "exited" && result.code !== 0) {
    const message = `${program} exited with code ${result.code}.`;
    return yield* new DriveFailure({
      operation: "read archive",
      cause:
        size === 0
          ? new ArchiveNothingRead(message)
          : new ArchiveReadFailed(message),
    });
  }
  yield* unchanged(file);
  return { bytes: Buffer.concat(chunks), complete: !more };
});

const signatureOf = Effect.fn("Archive.signatureOf")(function* (
  file: OpenedArchive,
) {
  return FileSignature.identify(
    yield* readAt(file, 0, FileSignature.headBytes),
    "",
  ).id;
});

/** The first entry `pattern` matches, refused when it is a hard link: those hold no bytes. */
const extractEntry = Effect.fn("Archive.extractEntry")(function* (
  file: OpenedArchive,
  pattern: string,
  signal: AbortSignal,
  firstBytes: number | null,
) {
  const read = yield* extract(
    file,
    "bsdtar",
    (source) => ["-x", "-O", "-q", "-f", source, "--", pattern],
    signal,
    firstBytes,
  );
  if (read.bytes.length > 0) return read;
  // The listing cannot tell a hard link from an empty file; `ls -l` lines start with `h`.
  const line = yield* extract(
    file,
    "bsdtar",
    (source) => ["-t", "-v", "-q", "-f", source, "--", pattern],
    signal,
    1,
  );
  if (line.bytes.toString() === "h")
    return yield* new DriveFailure({
      operation: "read archive",
      cause: new ArchiveEntryRefused(
        "This entry is a hard link to another file in the archive, which holds its contents. Open that file, or download the whole archive.",
      ),
    });
  return read;
});

/**
 * The entry `entry`, the first one by that name, read out of the archive: all of it, or with
 * `firstBytes`, only that many.
 */
const entry = Effect.fn("Archive.entry")(function* (
  file: OpenedArchive,
  entry: string,
  signal: AbortSignal,
  firstBytes: number | null = null,
) {
  if (!listable.has(yield* signatureOf(file)))
    return yield* new DriveFailure({
      operation: "read archive",
      cause: new ArchiveEntryRefused(
        "This file is not an archive Nimbus can open entries of.",
      ),
    });
  const pattern = literalPattern(entry);
  const nothingRead = (failure: DriveFailure) =>
    failure.cause instanceof ArchiveNothingRead;
  return yield* extractEntry(file, pattern, signal, firstBytes).pipe(
    Effect.catchIf(nothingRead, (first) =>
      // The listing leaves out the slash an absolute path is stored with; bsdtar matches it.
      extractEntry(file, `/${pattern}`, signal, firstBytes).pipe(
        Effect.catchIf(nothingRead, () => first),
      ),
    ),
  );
});

const compressedSignatures: ReadonlySet<SignatureId> = new Set(
  Object.values(singleFile),
);

/**
 * The file that a file compressed on its own holds, decompressed: all of it, or with
 * `firstBytes`, only that many.
 */
const decompress = Effect.fn("Archive.decompress")(function* (
  file: OpenedArchive,
  signal: AbortSignal,
  firstBytes: number | null = null,
) {
  if (!compressedSignatures.has(yield* signatureOf(file)))
    return yield* new DriveFailure({
      operation: "read archive",
      cause: new ArchiveEntryRefused(
        "This file is not compressed in a format Nimbus can decompress.",
      ),
    });
  return yield* extract(
    file,
    "bsdcat",
    (source) => [source],
    signal,
    firstBytes,
  );
});

/**
 * Archives read through bounded bsdtar processes. Inputs are untrusted user files; callers
 * check access before calling.
 */
export const ArchiveContentsEffects = {
  list,
  single,
  entry,
  decompress,
} as const;

export const ArchiveContents = {
  maxEntries,
  maxEntryBytes,
  parseLine,
  collector,
  /** Whether this server can list archives at all. */
  available: () => installed() !== null,
  list: previewPromise(list),
  single: previewPromise(single),
  entry: previewPromise(entry),
  decompress: previewPromise(decompress),
} as const;
