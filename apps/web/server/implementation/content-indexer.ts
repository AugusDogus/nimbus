import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import {
  CRAWLED_KEY,
  type ContentDoc,
  type ContentState,
  type ContentWrite,
} from "@nimbus/api/content-index";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import {
  ContentFormat,
  EXTRACTOR_VERSION,
  READER_ORDER,
  SIZE_CAPS,
  TEXT_READ_BYTES,
} from "../content-format";
import type { IndexerOptions } from "../content-indexer";
import type { ProcessStartFailure } from "../contracts/process";
import type { IndexingFailure } from "../contracts/content-indexing";
import * as Loop from "./content-index-loop";

type Stats = OpenedDriveFile["stats"];
type Entry = { path: string; stats: Stats };
type Reading = { state: ContentState; text: string };

export class Files extends Context.Service<
  Files,
  {
    relative: (absolute: string) => string | null;
    format: (relative: string) => ContentFormat | null;
    stat: (relative: string) => Effect.Effect<Stats | null, IndexingFailure>;
    walk: (
      relative: string,
      stopped: () => boolean,
    ) => Stream.Stream<Entry, IndexingFailure>;
    read: (
      relative: string,
      format: ContentFormat,
    ) => Effect.Effect<
      Reading | "binary" | "unavailable",
      IndexingFailure | ProcessStartFailure
    >;
  }
>()("@nimbus/web/server/implementation/content-indexer/Files") {}

type Options = Omit<IndexerOptions, "root" | "extractors" | "textLimit">;

export const make = Effect.fn("ContentIndexer.make")(function* ({
  writer,
  media,
  settleMs = 2_000,
  batchDocs = 256,
  batchChars = 4 * 1024 * 1024,
  flushMs = 1_000,
  bytesPerSecond = 20 * 1024 * 1024,
  report = () => {},
  failed = () => {},
}: Options) {
  const files = yield* Files;
  const control = yield* Loop.make();
  const changes = new Map<string, number>();
  const incoming = new Set<string>();
  // external: The watcher can deliver both sides of a rename in one turn. Give them the same deadline before waking the crawler.
  function settle() {
    const due = control.now() + settleMs;
    for (const relative of incoming) changes.set(relative, due);
    incoming.clear();
    control.nudge();
  }
  function queue(relative: string) {
    if (incoming.size === 0) queueMicrotask(settle);
    incoming.add(relative);
  }
  let crawlWanted = true;
  let batch: ContentWrite[] = [];
  let batchSize = 0;
  let batchSince = 0;
  let readyAt = 0;

  function flush() {
    if (batch.length === 0) return;
    const writing = batch;
    batch = [];
    batchSize = 0;
    writer.write(writing);
  }

  function add(entry: ContentWrite) {
    if (batch.length === 0) batchSince = control.now();
    batch = batch.filter((each) => each.path !== entry.path);
    batch.push(entry);
    batchSize += entry.text.length;
    if (batch.length >= batchDocs || batchSize >= batchChars) flush();
  }

  const flushDue = Loop.operation(() => {
    if (batch.length > 0 && control.now() - batchSince >= flushMs) flush();
  });

  const throttle = Effect.fn("ContentIndexer.throttle")(function* (
    bytes: number,
  ) {
    const now = control.now();
    readyAt = Math.max(readyAt, now) + (bytes / bytesPerSecond) * 1000;
    const wait = readyAt - now - 1000;
    if (wait > 0) yield* Effect.sleep(wait);
  });

  const listed = (relative: string) =>
    files.stat(relative).pipe(Effect.orElseSucceed(() => null));
  const current = (existing: ContentDoc | null, stats: Stats) =>
    existing?.size === stats.size &&
    existing.mtimeMs === stats.mtimeMs &&
    existing.extractor === EXTRACTOR_VERSION;

  const indexFile = Effect.fn("ContentIndexer.indexFile")(function* (
    relative: string,
    stats: Stats,
  ) {
    const format = files.format(relative);
    const existing = yield* Loop.operation(() => writer.get(relative));
    const removeExisting = () =>
      Loop.operation(() => {
        if (existing) {
          flush();
          writer.remove([relative]);
        }
        return false;
      });
    if (format === null) return yield* removeExisting();
    if (current(existing, stats)) return false;
    if (!existing) {
      const candidates = yield* Loop.operation(() =>
        writer.withIdentity(stats.dev, stats.ino),
      );
      for (const before of candidates) {
        if (!current(before, stats)) continue;
        if (!ContentFormat.same(files.format(before.path), format)) continue;
        const named = yield* listed(before.path);
        if (named?.dev === stats.dev && named.ino === stats.ino) continue;
        yield* Loop.operation(() => {
          flush();
          writer.relocate(before.path, relative);
        });
        return false;
      }
    }
    const version = {
      path: relative,
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      extractor: EXTRACTOR_VERSION,
    };
    if (stats.size > SIZE_CAPS[format.reader]) {
      yield* Loop.operation(() =>
        add({ ...version, state: "too-large", text: "" }),
      );
      return true;
    }
    const reply = yield* files.read(relative, format).pipe(
      Effect.catchTags({
        ProcessStartFailure: (error) =>
          Effect.sync(() => {
            failed(error);
            return "unavailable" as const;
          }),
      }),
    );
    if (reply === "unavailable") return false;
    yield* throttle(
      format.reader === "text" || format.reader === "sniff"
        ? Math.min(stats.size, TEXT_READ_BYTES)
        : stats.size,
    );
    if (reply === "binary") return yield* removeExisting();
    yield* Loop.operation(() => add({ ...version, ...reply }));
    return true;
  });

  const applyChange = Effect.fn("ContentIndexer.applyChange")(function* (
    relative: string,
  ) {
    const checked = yield* Effect.result(files.stat(relative));
    if (Result.isFailure(checked)) {
      failed(checked.failure.cause);
      return "there";
    }
    const stats = checked.success;
    if (stats === null || stats.isSymbolicLink()) return "gone";
    if (stats.isFile()) {
      media?.discover(relative, stats, true);
      yield* indexFile(relative, stats);
    } else if (stats.isDirectory()) {
      yield* Stream.runForEach(
        files.walk(relative, control.stopped),
        ({ path, stats }) => {
          media?.discover(path, stats, true);
          return indexFile(path, stats);
        },
      );
    }
    return "there";
  });

  const applyDueChanges = Effect.fn("ContentIndexer.applyDueChanges")(
    function* () {
      const now = control.now();
      const due: string[] = [];
      for (const [path, at] of changes) {
        if (at > now) continue;
        changes.delete(path);
        due.push(path);
      }
      const gone: string[] = [];
      for (const each of due) {
        if (!(yield* control.ready())) return true;
        if ((yield* applyChange(each)) === "gone") gone.push(each);
      }
      if (gone.length > 0) {
        yield* Loop.operation(() => {
          flush();
          writer.remove(gone);
          if (media) for (const each of gone) media.remove(each);
        });
      }
      return due.length > 0;
    },
  );

  const crawl = Effect.fn("ContentIndexer.crawl")(function* () {
    const started = control.now();
    const seen = new Set<string>();
    const wanted: { path: string; order: number; size: number }[] = [];
    media?.begin();
    yield* Stream.runForEach(
      files.walk("", control.stopped),
      ({ path, stats }) =>
        Loop.operation(() => {
          media?.discover(path, stats, false);
          const format = files.format(path);
          if (format === null) return;
          seen.add(path);
          if (current(writer.get(path), stats)) return;
          wanted.push({
            path,
            order: READER_ORDER[format.reader],
            size: stats.size,
          });
        }),
    );
    if (control.stopped()) return;
    media?.finish();
    const missing: string[] = [];
    const paths = yield* Loop.operation(writer.paths);
    for (const indexed of paths) {
      if (seen.has(indexed)) continue;
      if (files.format(indexed) === null) {
        missing.push(indexed);
        continue;
      }
      const checked = yield* Effect.result(files.stat(indexed));
      if (control.stopped()) return;
      const unreadable = Result.isFailure(checked);
      if (!unreadable && !checked.success?.isFile()) missing.push(indexed);
    }
    yield* Loop.operation(() => {
      flush();
      if (missing.length > 0) writer.remove(missing);
    });
    wanted.sort((a, b) => a.order - b.order || a.size - b.size);
    let read = 0;
    for (const { path } of wanted) {
      yield* applyDueChanges();
      if (!(yield* control.ready())) return;
      const stats = yield* listed(path);
      if (stats?.isFile() && (yield* indexFile(path, stats))) read++;
      yield* flushDue;
    }
    if (control.stopped()) return;
    yield* Loop.operation(() => {
      flush();
      const first = writer.meta(CRAWLED_KEY) !== "1";
      writer.setMeta(CRAWLED_KEY, "1");
      if (read >= 1000) writer.optimize();
      report({
        files: seen.size,
        read,
        removed: missing.length,
        elapsedMs: control.now() - started,
        crawled: first || read > 0 || missing.length > 0,
      });
    });
  });

  const pass = Effect.fn("ContentIndexer.pass")(function* () {
    if (crawlWanted) {
      crawlWanted = false;
      return yield* crawl();
    }
    if (yield* applyDueChanges()) return;
    yield* flushDue;
    let wait = batch.length > 0 ? flushMs : 60_000;
    const now = control.now();
    for (const at of changes.values()) wait = Math.min(wait, at - now);
    yield* control.idle(wait);
  });

  const run = control
    .run(pass(), (error) => {
      failed(error);
      batch = [];
      batchSize = 0;
    })
    .pipe(Effect.ensuring(Effect.sync(flush)));

  return {
    run,
    changed(file: string) {
      const relative = files.relative(file);
      if (relative === null) return;
      queue(relative);
    },
    relocated(from: string, to: string) {
      flush();
      const readAnotherWay =
        writer.get(from) !== null &&
        !ContentFormat.same(files.format(from), files.format(to));
      if (readAnotherWay) {
        writer.remove([from, to]);
        queue(to);
        return;
      }
      writer.relocate(from, to);
    },
    rescan() {
      crawlWanted = true;
      control.nudge();
    },
    pause: control.pause,
    stop: control.stop,
  };
});
