import type { ReadStream } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import * as Effect from "effect/Effect";
import { check, io } from "@nimbus/api/drive-runtime";
import { previewPromise } from "./preview-runtime";
import { DriveFile } from "@nimbus/api/drive-file";
import { ZipFile } from "yazl";
import type { ArchiveEntry } from "./routes/archive-entries";
import { streamBody } from "./file-response";

// yazl opens each file long after listing it. Check access again immediately before
// opening and once open, and keep ownership of the descriptor until its stream takes over.
const openEntry = previewPromise(
  Effect.fn("Zip.openEntry")(function* (
    entry: Extract<ArchiveEntry, { type: "file" }>,
    stopped: () => boolean,
  ) {
    if (stopped()) return null;
    yield* io("authorize ZIP entry", () => entry.authorize());
    if (stopped()) return null;
    const { handle } = yield* io("open ZIP entry", () =>
      DriveFile.openFile(entry.absolute),
    );
    const close = io("close ZIP entry", () => handle.close());
    yield* io("confirm opened ZIP entry", () => entry.confirm()).pipe(
      Effect.tapError(() => close),
    );
    if (stopped()) {
      yield* close;
      return null;
    }
    // 1 MiB reads measured twice the throughput of the 64 KiB default.
    return yield* check("stream ZIP entry", () =>
      handle.createReadStream({ highWaterMark: 1 << 20 }),
    ).pipe(Effect.tapError(() => close));
  }),
);

/**
 * An entry's name inside the archive. yazl refuses a name that starts like a Windows drive
 * (`A: notes.txt`), which would also extract there as a path on that drive.
 */
const archivedName = (name: string) => name.replace(/^([a-zA-Z]):/, "$1_");

/**
 * Stream a ZIP of `entries` as a response body. Entries are stored without
 * compression: most large files are already compressed, and STORE runs at
 * disk speed (measured: 50,000 small files about five times faster than
 * archiver with a third of its memory). yazl writes ZIP64 records when sizes
 * or counts need them. Files are opened one at a time, when yazl reaches them.
 *
 * patches/yazl@3.3.1.patch: yazl looked for the next unfinished entry from the first one each
 * time it wrote, so an archive of n files cost n² steps; the patch remembers where it got to.
 * Worth offering upstream (thejoshwolfe/yazl), then dropping.
 */
export function zipStream(
  entries: AsyncIterable<ArchiveEntry>,
  signal: AbortSignal | null,
  describe: string,
) {
  const zip = new ZipFile();
  // yazl's stream is a Node PassThrough; the declared type is the wider readable interface.
  const output =
    zip.outputStream instanceof PassThrough ? zip.outputStream : null;
  if (!output)
    throw new Error("yazl did not provide a Node PassThrough output stream.");
  const body = streamBody(output);
  const stopped = () => output.destroyed;
  const abort = () =>
    output.destroy(
      new DOMException("The ZIP download was cancelled.", "AbortError"),
    );
  let active: ReadStream | null = null;
  // Client disconnects and cancelled downloads close the output. Stop walking and reading then.
  output.once("close", () => {
    signal?.removeEventListener("abort", abort);
    active?.destroy();
  });
  if (signal?.aborted) {
    abort();
    return body;
  }
  signal?.addEventListener("abort", abort, { once: true });
  // yazl reports a file it could not open, or one whose size changed since it was listed, as
  // an error on the archive, but not a file that fails while it is read; either, unheard,
  // would end the process. Each ends this download instead.
  const fail = (error: Error) => {
    if (output.destroyed) return;
    console.warn(
      `ZIP download of ${describe} stopped: ${error.message.replace(/\.$/, "")}. The download is incomplete; files are unaffected. Downloading again includes the current files.`,
    );
    output.destroy(error);
  };
  zip.on("error", fail);
  void (async () => {
    for await (const entry of entries) {
      if (stopped()) return;
      if (entry.type === "dir") {
        zip.addEmptyDirectory(archivedName(entry.name), { mtime: entry.mtime });
        continue;
      }
      zip.addReadStreamLazy(
        archivedName(entry.name),
        { size: entry.size, mtime: entry.mtime, compress: false },
        (callback) => {
          void openEntry(entry, stopped).then(
            (stream) => {
              if (!stream) return;
              if (stopped()) {
                stream.destroy();
                return;
              }
              active = stream;
              stream.on("error", fail);
              stream.once("close", () => {
                if (active === stream) active = null;
              });
              callback(null, stream);
            },
            (error: unknown) =>
              // yazl fails the whole archive on an error and reads nothing from the stream.
              callback(
                error instanceof Error
                  ? error
                  : new Error(`Opening ${entry.name} for the ZIP failed.`),
                Readable.from([]),
              ),
          );
        },
      );
    }
    zip.end();
  })().catch((error: unknown) => {
    console.error(
      `ZIP download of ${describe} failed while reading the drive.`,
      error,
    );
    output.destroy(
      error instanceof Error ? error : new Error("ZIP generation failed."),
    );
  });
  return body;
}
