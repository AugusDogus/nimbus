import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { IndexingFailure } from "./contracts/content-indexing";
import * as Crawl from "./implementation/content-indexer";
import * as Schema from "effect/Schema";
import { ProcessFailure, ProcessStartFailure } from "./contracts/process";
import { readdir, lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import {
  type ContentIndexWriter,
  type ContentState,
} from "@nimbus/api/content-index";
import { DescriptorPath } from "@nimbus/api/descriptor-path";
import { DriveFile, type OpenedDriveFile } from "@nimbus/api/drive-file";
import { isApiError, isFsError } from "@nimbus/api/safe-path";
import { DocumentText, TEXT_LIMIT } from "@nimbus/documents/document-text";
import { FileKind } from "@/lib/file-kind";
import { ContentFormat, TEXT_READ_BYTES } from "./content-format";
import type { ExtractReply, ExtractRequest } from "./content-extract-protocol";
import type { MediaIndexer } from "./media-indexer";
import type { ContentExtractors } from "./content-extractors";

/**
 * Keeps the content index (@nimbus/api/content-index) in line with the drive's files. It runs
 * in the indexer worker, the index's only writer, and reads files one at a time:
 *
 * - The first crawl walks the drive and reads every file whose version the index does not have,
 *   text first and smallest first, so most files become searchable early. A restart crawls
 *   again, which skips every file already read: it resumes where it stopped.
 * - Watcher events name paths that changed. Each waits `settleMs` (a file still being written
 *   is read once), then is read again if its size or modification time changed. A path that
 *   is gone is forgotten, with everything under it. A file found at a new path with the
 *   device, inode, size and time of one whose path is gone was renamed: its row moves.
 * - Moves Nimbus makes itself arrive as `relocated`, and move rows without reading anything.
 * - The periodic disk check crawls again, catching anything the watcher missed.
 *
 * Writes are batched (one commit per `batchDocs` files or `batchChars` characters, or after
 * `flushMs`), reading is limited to `bytesPerSecond`, and `pause` holds everything back while
 * the server is busy, so indexing never makes serving files wait.
 */
export type IndexerOptions = {
  root: string;
  writer: ContentIndexWriter;
  extractors: Pick<ContentExtractors, "extract" | "pdf">;
  media?: Pick<MediaIndexer, "begin" | "discover" | "finish" | "remove">;
  settleMs?: number;
  batchDocs?: number;
  batchChars?: number;
  flushMs?: number;
  bytesPerSecond?: number;
  /** Characters of text kept per file. */
  textLimit?: number;
  /** Told of what each crawl did, for the server's log. */
  report?: (report: CrawlReport) => void;
  /** Told of failures that stop a crawl or a change, for the server's log. */
  failed?: (error: unknown) => void;
};

export type CrawlReport = {
  files: number;
  read: number;
  removed: number;
  elapsedMs: number;
  /** Whether every file has now been read at least once. */
  crawled: boolean;
};

/** Names browsing hides (file-browser.ts): Nimbus's private folder, control characters, backslashes. */
const unservable = (name: string) =>
  name.toLowerCase() === ".nimbus" || /[\x00-\x1f\\]/.test(name);

/** Why a listed file could not be opened: gone, a symlink or special file now, or unreadable. */
const unopenable = (error: unknown) =>
  isApiError(error, "NOT_FOUND") ||
  isApiError(error, "BAD_REQUEST") ||
  isApiError(error, "FORBIDDEN") ||
  (error instanceof Error && "syscall" in error);

const failedToStart = Schema.is(ProcessStartFailure);

/** The state a reply stores, and its text. */
function stored(reply: ExtractReply): { state: ContentState; text: string } {
  switch (reply.type) {
    case "text":
      return { state: reply.partial ? "partial" : "text", text: reply.text };
    case "too-large":
    case "encrypted":
    case "damaged":
    case "timeout":
    case "failed":
      return { state: reply.type, text: "" };
  }
}

const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new IndexingFailure({ cause }),
  });

type Extractors = {
  extract: (
    request: ExtractRequest,
  ) => Effect.Effect<ExtractReply, ProcessStartFailure | IndexingFailure>;
  pdf: (
    file: string,
    limit: number,
  ) => Effect.Effect<ExtractReply, ProcessFailure>;
};

function filesFor(root: string, extractors: Extractors, textLimit: number) {
  const absolute = (relative: string) => path.join(root, relative);
  /** The text of a file read in this worker: its first bytes, decoded. */
  async function readText(
    opened: OpenedDriveFile,
    format: "plain" | "subtitles" | "sniff",
  ): Promise<ExtractReply | null> {
    const length = Math.min(opened.stats.size, TEXT_READ_BYTES);
    const bytes = new Uint8Array(length);
    const { bytesRead } = await opened.handle.read(bytes, 0, length, 0);
    const head = bytes.subarray(0, bytesRead);
    if (
      format === "sniff" &&
      FileKind.sniff({ type: "unknown" }, head).type !== "text"
    )
      return null;
    const read = DocumentText.read(
      head,
      format === "sniff" ? "plain" : format,
      textLimit,
    );
    // A text cut at the bytes read was cut, whatever the characters say.
    return read.type === "text" && opened.stats.size > bytesRead
      ? { ...read, partial: true }
      : read;
  }

  const read = Effect.fn("ContentFiles.read")(function* (
    relative: string,
    format: ContentFormat,
  ) {
    const file = absolute(relative);
    const reply = yield* Effect.acquireUseRelease(
      io(() => DriveFile.openFile(file, root)),
      (
        opened,
      ): Effect.Effect<
        ExtractReply | null,
        IndexingFailure | ProcessStartFailure
      > => {
        if (format.reader === "text" || format.reader === "sniff")
          return io(() =>
            readText(
              opened,
              format.reader === "sniff" ? "sniff" : format.format,
            ),
          );
        const through = DescriptorPath.available
          ? `/proc/${process.pid}/fd/${opened.handle.fd}`
          : file;
        if (format.reader === "pdf")
          return extractors
            .pdf(through, textLimit)
            .pipe(
              Effect.mapError(
                (error) => new IndexingFailure({ cause: error.cause ?? error }),
              ),
            );
        return extractors.extract({ path: through, format, limit: textLimit });
      },
      (opened) => io(() => opened.handle.close()),
    );
    return reply === null ? ("binary" as const) : stored(reply);
  });

  /** Every file under the folder `relative`, listed without following symlinks. */
  async function* walk(
    relative: string,
    stopped: () => boolean,
  ): AsyncGenerator<{
    path: string;
    stats: Stats;
  }> {
    const folders = [relative];
    while (folders.length > 0 && !stopped()) {
      const folder = folders.pop() ?? "";
      let entries;
      try {
        entries = await readdir(absolute(folder), { withFileTypes: true });
      } catch (error) {
        if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) continue;
        // Unreadable: the names index reports it; its files keep what was read before.
        continue;
      }
      for (const entry of entries) {
        if (stopped()) return;
        if (unservable(entry.name)) continue;
        const child = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory()) folders.push(child);
        else if (entry.isFile()) {
          const stats = await lstat(absolute(child)).catch(() => null);
          if (stats?.isFile()) yield { path: child, stats };
        }
      }
    }
  }

  return Layer.succeed(Crawl.Files, {
    relative: (file) => {
      const relative = path.relative(root, file);
      if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        return null;
      const parts = relative.split(path.sep);
      return parts.some(unservable) ? null : parts.join("/");
    },
    format: (relative) => ContentFormat.of(path.basename(relative)),
    stat: (relative) =>
      io(() => lstat(absolute(relative))).pipe(
        Effect.catchIf(
          ({ cause }) =>
            isFsError(cause, "ENOENT") ||
            isFsError(cause, "ENOTDIR") ||
            isFsError(cause, "ELOOP"),
          () => Effect.succeed(null),
        ),
      ),
    walk: (relative, stopped) =>
      Stream.fromAsyncIterable(
        walk(relative, stopped),
        (cause) => new IndexingFailure({ cause }),
      ),
    read: (relative, format) =>
      read(relative, format).pipe(
        Effect.catchIf(
          (error) => !failedToStart(error) && unopenable(error.cause),
          () => Effect.succeed("unavailable" as const),
        ),
      ),
  });
}

export const openContentIndexer = ({
  root,
  extractors,
  textLimit = TEXT_LIMIT,
  ...options
}: Omit<IndexerOptions, "extractors"> & { extractors: Extractors }) =>
  Crawl.make(options).pipe(
    Effect.provide(filesFor(root, extractors, textLimit)),
  );

export function createContentIndexer({
  extractors,
  ...options
}: IndexerOptions) {
  const job = Effect.runSync(
    openContentIndexer({
      ...options,
      extractors: {
        extract: (request) =>
          Effect.tryPromise({
            try: () => extractors.extract(request),
            catch: (cause) =>
              failedToStart(cause) ? cause : new IndexingFailure({ cause }),
          }),
        pdf: (file, limit) =>
          Effect.tryPromise({
            try: () => extractors.pdf(file, limit),
            catch: (cause) =>
              new ProcessFailure({ message: "PDF extraction failed.", cause }),
          }),
      },
    }),
  );
  let running: Promise<void> | undefined;
  return {
    start() {
      running ??= Effect.runPromise(job.run);
    },
    changed: job.changed,
    relocated: job.relocated,
    rescan: job.rescan,
    pause: job.pause,
    stop() {
      job.stop();
      return running ?? Promise.resolve();
    },
  };
}

export type ContentIndexer = ReturnType<typeof createContentIndexer>;
