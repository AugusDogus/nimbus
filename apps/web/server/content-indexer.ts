import * as Schema from "effect/Schema";
import { ProcessStartFailure } from "./contracts/process";
import { readdir, lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import {
  CRAWLED_KEY,
  type ContentIndexWriter,
  type ContentState,
  type ContentWrite,
} from "@nimbus/api/content-index";
import { DescriptorPath } from "@nimbus/api/descriptor-path";
import { DriveFile } from "@nimbus/api/drive-file";
import { isApiError, isFsError } from "@nimbus/api/safe-path";
import { DocumentText, TEXT_LIMIT } from "@nimbus/documents/document-text";
import { FileKind } from "@/lib/file-kind";
import {
  ContentFormat,
  EXTRACTOR_VERSION,
  READER_ORDER,
  SIZE_CAPS,
  TEXT_READ_BYTES,
} from "./content-format";
import type { ExtractReply } from "./content-extract-protocol";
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

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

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

export function createContentIndexer({
  root,
  writer,
  extractors,
  media,
  settleMs = 2_000,
  batchDocs = 256,
  batchChars = 4 * 1024 * 1024,
  flushMs = 1_000,
  bytesPerSecond = 20 * 1024 * 1024,
  textLimit = TEXT_LIMIT,
  report = () => {},
  failed = () => {},
}: IndexerOptions) {
  /** Changed paths, each with when it may be read. */
  const changes = new Map<string, number>();
  /** Files the current crawl will read, best first. */
  let crawlQueue: string[] = [];
  let crawlWanted = false;
  let crawling = false;
  let stopped = false;
  let pausedUntil = 0;
  let wake: (() => void) | null = null;
  let batch: ContentWrite[] = [];
  let batchSize = 0;
  let batchSince = 0;
  /** Reading allowance: the time by which what was read so far may have been read. */
  let readyAt = 0;

  const absolute = (relative: string) => path.join(root, relative);

  function nudge() {
    const wakeUp = wake;
    wake = null;
    wakeUp?.();
  }

  /** Wait up to `ms`, or until new work arrives. */
  function idle(ms: number) {
    if (stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  function flush() {
    if (batch.length === 0) return;
    const writing = batch;
    batch = [];
    batchSize = 0;
    writer.write(writing);
  }

  function add(entry: ContentWrite) {
    if (batch.length === 0) batchSince = Date.now();
    // A later read of the same path in one batch replaces the earlier.
    batch = batch.filter((each) => each.path !== entry.path);
    batch.push(entry);
    batchSize += entry.text.length;
    if (batch.length >= batchDocs || batchSize >= batchChars) flush();
  }

  /** Wait for the reading allowance, then spend `bytes` of it. */
  async function throttle(bytes: number) {
    const now = Date.now();
    readyAt = Math.max(readyAt, now) + (bytes / bytesPerSecond) * 1000;
    const wait = readyAt - now - 1000;
    // A second's worth may be read ahead, so small files are never slowed down.
    if (wait > 0) await sleep(wait);
  }

  /** The text of a file read in this worker: its first bytes, decoded. */
  async function readText(
    file: string,
    format: "plain" | "subtitles" | "sniff",
  ): Promise<ExtractReply | null> {
    const opened = await DriveFile.openFile(file, root);
    try {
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
    } finally {
      await opened.handle.close();
    }
  }

  /** The text of a file read by a bounded process, through a descriptor checked to be it. */
  async function readBounded(file: string, format: ContentFormat) {
    const opened = await DriveFile.openFile(file, root);
    try {
      const through = DescriptorPath.available
        ? `/proc/${process.pid}/fd/${opened.handle.fd}`
        : file;
      if (format.reader === "pdf")
        return await extractors.pdf(through, textLimit);
      if (format.reader === "document" || format.reader === "sheet")
        return await extractors.extract({
          path: through,
          format,
          limit: textLimit,
        });
      return null;
    } finally {
      await opened.handle.close();
    }
  }

  /** Whether the file a row names is still there as the same file. */
  async function stillThere(relative: string, dev: number, ino: number) {
    const stats = await lstat(absolute(relative)).catch(() => null);
    return stats !== null && stats.dev === dev && stats.ino === ino;
  }

  /**
   * Bring the file at `relative` up to date: nothing when the index has its version, a row
   * moved when it is a renamed file the index has, otherwise read. Returns whether it was read.
   */
  async function indexFile(relative: string, stats: Stats) {
    const format = ContentFormat.of(path.basename(relative));
    const existing = writer.get(relative);
    if (format === null) {
      if (existing) {
        flush();
        writer.remove([relative]);
      }
      return false;
    }
    const version = {
      path: relative,
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      extractor: EXTRACTOR_VERSION,
    };
    if (
      existing &&
      existing.size === stats.size &&
      existing.mtimeMs === stats.mtimeMs &&
      existing.extractor === EXTRACTOR_VERSION
    )
      return false;
    if (!existing)
      for (const before of writer.withIdentity(stats.dev, stats.ino))
        if (
          before.size === stats.size &&
          before.mtimeMs === stats.mtimeMs &&
          before.extractor === EXTRACTOR_VERSION &&
          !(await stillThere(before.path, stats.dev, stats.ino))
        ) {
          flush();
          writer.relocate(before.path, relative);
          return false;
        }
    if (stats.size > SIZE_CAPS[format.reader]) {
      add({ ...version, state: "too-large", text: "" });
      return true;
    }
    const file = absolute(relative);
    let reply: ExtractReply | null;
    try {
      reply =
        format.reader === "text" || format.reader === "sniff"
          ? await readText(
              file,
              format.reader === "sniff" ? "sniff" : format.format,
            )
          : await readBounded(file, format);
    } catch (error) {
      // Gone, replaced by a folder or a symlink since it was listed: its own event follows.
      if (unopenable(error)) return false;
      // A launcher failure says nothing about the file. Leave it pending for the next crawl.
      if (failedToStart(error)) {
        failed(error);
        return false;
      }
      throw error;
    }
    await throttle(
      format.reader === "text" || format.reader === "sniff"
        ? Math.min(stats.size, TEXT_READ_BYTES)
        : stats.size,
    );
    if (reply === null) {
      if (existing) {
        flush();
        writer.remove([relative]);
      }
      return false;
    }
    add({ ...version, ...stored(reply) });
    return true;
  }

  /** Every file under the folder `relative`, listed without following symlinks. */
  async function* walk(relative: string): AsyncGenerator<{
    path: string;
    stats: Stats;
  }> {
    const folders = [relative];
    while (folders.length > 0 && !stopped) {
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

  /** A changed path: read it, or everything under it, or forget it. */
  async function applyChange(relative: string) {
    const stats = await lstat(absolute(relative)).catch((error: unknown) => {
      if (
        isFsError(error, "ENOENT") ||
        isFsError(error, "ENOTDIR") ||
        isFsError(error, "ELOOP")
      )
        return null;
      throw error;
    });
    if (stats === null || stats.isSymbolicLink()) return "gone";
    if (stats.isFile()) {
      media?.discover(relative, stats, true);
      await indexFile(relative, stats);
    } else if (stats.isDirectory())
      for await (const file of walk(relative)) {
        media?.discover(file.path, file.stats, true);
        await indexFile(file.path, file.stats);
        if (stopped) break;
      }
    return "there";
  }

  /** Changes whose wait is over: paths still there first, so a rename moves rows before the old path is forgotten. */
  async function applyDueChanges() {
    const now = Date.now();
    const due = [...changes].filter(([, at]) => at <= now).map(([p]) => p);
    if (due.length === 0) return false;
    for (const each of due) changes.delete(each);
    const gone: string[] = [];
    for (const each of due) {
      if (stopped) return true;
      await waitWhilePaused();
      if (stopped) return true;
      if ((await applyChange(each)) === "gone") gone.push(each);
    }
    if (gone.length > 0) {
      flush();
      writer.remove(gone);
      if (media) for (const each of gone) media.remove(each);
    }
    return true;
  }

  async function waitWhilePaused() {
    while (!stopped && Date.now() < pausedUntil)
      await idle(pausedUntil - Date.now());
  }

  /** Walk the drive: forget what is gone, and queue what the index lacks. */
  async function startCrawl() {
    const started = Date.now();
    const seen = new Set<string>();
    const wanted: { path: string; order: number; size: number }[] = [];
    media?.begin();
    for await (const file of walk("")) {
      media?.discover(file.path, file.stats, false);
      const format = ContentFormat.of(path.basename(file.path));
      if (format === null) continue;
      seen.add(file.path);
      const existing = writer.get(file.path);
      if (
        existing?.size === file.stats.size &&
        existing.mtimeMs === file.stats.mtimeMs &&
        existing.extractor === EXTRACTOR_VERSION
      )
        continue;
      wanted.push({
        path: file.path,
        order: READER_ORDER[format.reader],
        size: file.stats.size,
      });
    }
    if (stopped) return null;
    media?.finish();
    // Rows the walk did not meet, unless the file appeared after its folder was listed.
    const missing: string[] = [];
    for (const indexed of writer.paths()) {
      if (seen.has(indexed)) continue;
      const stats = await lstat(absolute(indexed)).catch(() => null);
      if (!stats?.isFile() || ContentFormat.of(path.basename(indexed)) === null)
        missing.push(indexed);
    }
    flush();
    if (missing.length > 0) writer.remove(missing);
    wanted.sort((a, b) => a.order - b.order || a.size - b.size);
    crawlQueue = wanted.map((each) => each.path);
    return { started, files: seen.size, removed: missing.length };
  }

  async function crawl() {
    crawling = true;
    try {
      const plan = await startCrawl();
      if (plan === null) return;
      let read = 0;
      while (crawlQueue.length > 0 && !stopped) {
        // Live changes go first: they are what someone is waiting to find.
        await applyDueChanges();
        await waitWhilePaused();
        if (stopped) break;
        const next = crawlQueue.shift();
        if (next === undefined) break;
        const stats = await lstat(absolute(next)).catch(() => null);
        if (stats?.isFile() && (await indexFile(next, stats))) read++;
        if (batch.length > 0 && Date.now() - batchSince >= flushMs) flush();
      }
      if (stopped) return;
      flush();
      const first = writer.meta(CRAWLED_KEY) !== "1";
      writer.setMeta(CRAWLED_KEY, "1");
      // Merging segments costs a few seconds over a large index: after big crawls only.
      if (read >= 1000) writer.optimize();
      report({
        files: plan.files,
        read,
        removed: plan.removed,
        elapsedMs: Date.now() - plan.started,
        crawled: first || read > 0 || plan.removed > 0,
      });
    } finally {
      crawling = false;
      crawlQueue = [];
    }
  }

  async function run() {
    while (!stopped) {
      try {
        await waitWhilePaused();
        if (stopped) break;
        if (crawlWanted && !crawling) {
          crawlWanted = false;
          await crawl();
          continue;
        }
        if (await applyDueChanges()) continue;
        if (batch.length > 0 && Date.now() - batchSince >= flushMs) flush();
        let nextDue = Number.POSITIVE_INFINITY;
        for (const at of changes.values()) nextDue = Math.min(nextDue, at);
        const wait = batch.length > 0 ? flushMs : 60_000;
        await idle(
          Number.isFinite(nextDue)
            ? Math.max(0, Math.min(nextDue - Date.now(), wait))
            : wait,
        );
      } catch (error) {
        failed(error);
        batch = [];
        batchSize = 0;
        await idle(5_000);
      }
    }
    flush();
  }

  let running: Promise<void> | null = null;

  return {
    /** Start indexing with a crawl. */
    start() {
      crawlWanted = true;
      running ??= run();
    },
    /** A watcher event for the absolute path `file`. */
    changed(file: string) {
      const relative = path.relative(root, file);
      if (
        relative === "" ||
        relative.startsWith("..") ||
        path.isAbsolute(relative)
      )
        return;
      const parts = relative.split(path.sep);
      if (parts.some(unservable)) return;
      changes.set(parts.join("/"), Date.now() + settleMs);
      nudge();
    },
    /** Nimbus moved `from` to `to` (drive paths): its rows move with it, nothing is read again. */
    relocated(from: string, to: string) {
      flush();
      writer.relocate(from, to);
    },
    /** Crawl again, as the periodic disk check and a watcher that lost events ask. */
    rescan() {
      crawlWanted = true;
      nudge();
    },
    /** Read nothing for `ms`: the server is busy. */
    pause(ms: number) {
      pausedUntil = Math.max(pausedUntil, Date.now() + ms);
    },
    /** Stop after the file being read, writing what was read. */
    async stop() {
      stopped = true;
      nudge();
      await running;
    },
  };
}

export type ContentIndexer = ReturnType<typeof createContentIndexer>;
