import path from "node:path";
import type { DriveStore, ShareMode } from "@nimbus/api/drive-store";
import { DriveFile } from "@nimbus/api/drive-file";
import { safePath } from "@nimbus/api/file-operations";
import { ContentDisposition } from "@/server/content-disposition";
import { EditLimits } from "@/lib/edit-limits";
import { FileInspection } from "@/lib/file-inspection";
import { FileKind } from "@/lib/file-kind";
import { FileSignature } from "@/lib/file-signature";
import {
  ArchiveChanged,
  ArchiveContents,
  ArchiveEntryRefused,
  ArchiveReadFailed,
  ArchiveToolUnavailable,
} from "@/server/archive-contents";
import { DeadShareMessage } from "@/server/dead-share-message";
import { FileVersion } from "@/server/file-version";
import { httpError } from "@/server/http-error";
import type { Authorized } from "@/server/pdf-pages-route";
import { SharePolicy } from "@/server/share-policy";
import { SqliteContents } from "@/server/sqlite-contents";

/**
 * What the inspect endpoints answer: `?path=` alone an archive's entries, `&bytes=<n>` a file's
 * first bytes for a hex view, and `&entry=<name>` one file out of an archive, shown inline when
 * it is text or an image, or with `&download=1` as a download. A file compressed on its own
 * holds one file, which any entry name answers with. For a database, `?path=` alone answers its
 * tables, and `&table=<name>` that table's first rows.
 */
type Target =
  | { type: "contents" }
  | { type: "head"; bytes: number }
  | { type: "entry"; name: string; download: boolean }
  | { type: "table"; name: string };

function target(url: URL): Target | null {
  const bytes = url.searchParams.get("bytes");
  const entry = url.searchParams.get("entry");
  const table = url.searchParams.get("table");
  if (table !== null)
    return bytes !== null ||
      entry !== null ||
      table === "" ||
      table.length > 4096
      ? null
      : { type: "table", name: table };
  if (bytes !== null)
    return entry === null && FileInspection.isHeadSize(Number(bytes))
      ? { type: "head", bytes: Number(bytes) }
      : null;
  if (entry !== null)
    return entry === "" || entry.length > 4096
      ? null
      : {
          type: "entry",
          name: entry,
          download: url.searchParams.get("download") === "1",
        };
  return { type: "contents" };
}

/** Which kinds each request reads: contents of both, entries of archives, tables of databases. */
const reads = (wanted: Target, kind: FileKind) =>
  wanted.type === "head" ||
  (wanted.type === "contents" &&
    (kind.type === "archive" || kind.type === "database")) ||
  (wanted.type === "entry" && kind.type === "archive") ||
  (wanted.type === "table" && kind.type === "database");

/**
 * Every answer, JSON included, is sandboxed as a file's bytes are: one opened directly as a
 * document runs nothing and loads nothing.
 */
const answerHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
};

const json = (status: number, error: string) =>
  Response.json({ error }, { status, headers: answerHeaders });

/**
 * The Content-Type an entry is shown inline with, or null when it is only downloaded. One whose
 * name says nothing shows as text, once its first bytes are found to be text.
 */
function inlineType(name: string) {
  const kind = FileKind.of(name);
  return FileInspection.entryView(name) === null
    ? null
    : kind.type === "image"
      ? kind.mime
      : FileKind.previewContentType(
          kind.type === "unknown" ? { type: "text" } : kind,
        );
}

const aborted = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError";

function failure(request: Request, error: unknown) {
  if (error instanceof ArchiveToolUnavailable) return json(501, error.message);
  if (error instanceof ArchiveChanged) return json(409, error.message);
  if (error instanceof ArchiveEntryRefused) return json(422, error.message);
  if (error instanceof ArchiveReadFailed) {
    console.warn(
      `Nimbus could not read an archive for ${new URL(request.url).search}. The file is unchanged; the visitor can still download it.`,
      error,
    );
    return json(
      422,
      "Nimbus could not read this file out of the archive. It may be damaged or encrypted. Download the archive to open it instead.",
    );
  }
  return httpError(error);
}

/** Close the file's descriptor; a failure loses nothing of the visitor's, so it is logged. */
async function release(handle: { close(): Promise<void> }) {
  try {
    await handle.close();
  } catch (error) {
    console.warn(
      "Nimbus could not close a file it inspected. The file is unchanged; the descriptor is released when the process ends.",
      error,
    );
  }
}

/**
 * Like a PDF's rendered pages, an inspection on a public link is a counted view: the first
 * one claims a download and proves it with the same cookie pages do, so more of it (more
 * bytes, an archive's entries) and the whole file continue that view without counting again.
 * An entry is only ever served as part of a counted view, never as a free copy, and a
 * preview-only link never downloads one.
 */
async function serve(
  request: Request,
  authorize: (url: URL) => Promise<Authorized | Response>,
  store: Pick<DriveStore, "claimDownload" | "refundDownload">,
) {
  try {
    const url = new URL(request.url);
    const wanted = target(url);
    if (!wanted)
      return json(
        400,
        `Ask for an archive's entries or a database's tables, one entry or table by name, or the first ${FileInspection.headSizes.join(" or ")} bytes.`,
      );
    const authorized = await authorize(url);
    if (authorized instanceof Response) return authorized;
    const { access, relative, share } = authorized;
    access.require(relative, "read");
    const name = path.basename(relative);
    const kind = FileKind.of(name);
    if (!reads(wanted, kind))
      return json(415, "Only archives and databases have contents to list.");
    if (wanted.type === "entry" && wanted.download && share?.mode === "view")
      return json(
        403,
        "This link allows previews only. Ask the owner for a download link.",
      );
    const file = await DriveFile.openFile((await safePath(relative)).absolute);
    // Null once the request left: it gets no answer, and a view claimed for it is given back.
    let answer: Response | null;
    let claimed = false;
    try {
      const version = FileVersion.of(file.stats);
      const viewed =
        share !== null &&
        SharePolicy.continuesTransfer(request, share, relative, version);
      if (
        (wanted.type === "entry" || wanted.type === "table") &&
        share !== null &&
        !viewed
      )
        return json(
          403,
          wanted.type === "entry"
            ? "Reload the page to open files in this archive."
            : "Reload the page to open tables in this database.",
        );
      if (share !== null && !viewed) {
        if (SharePolicy.availability(share, Date.now()).kind === "exhausted")
          return json(404, DeadShareMessage.exhausted);
        // Atomic, like a download: of two views for the last one, only one claims it.
        if (!(await store.claimDownload(share.id)))
          return json(404, DeadShareMessage.exhausted);
        claimed = true;
      }
      try {
        answer = await respond(request, wanted, file, name, kind, share?.mode);
      } catch (error) {
        answer = aborted(error) ? null : failure(request, error);
      }
    } finally {
      await release(file.handle);
    }
    if (answer === null || request.signal.aborted) {
      if (claimed && share !== null) await store.refundDownload(share.id);
      return new Response(null, { status: 499 });
    }
    if (claimed && share !== null) {
      if (answer.ok)
        SharePolicy.allowPagesView(
          request,
          answer,
          share,
          relative,
          FileVersion.of(file.stats),
        );
      else await store.refundDownload(share.id);
    }
    return answer;
  } catch (error) {
    if (aborted(error)) return new Response(null, { status: 499 });
    return httpError(error);
  }
}

async function respond(
  request: Request,
  wanted: Target,
  file: Awaited<ReturnType<typeof DriveFile.openFile>>,
  name: string,
  kind: FileKind,
  mode: ShareMode | undefined,
) {
  const headers = answerHeaders;
  if (wanted.type === "head") {
    // Enough to name what the file is, even where the bytes themselves are not sent.
    const buffer = new Uint8Array(
      Math.min(
        Math.max(wanted.bytes, FileSignature.headBytes),
        file.stats.size,
      ),
    );
    const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, 0);
    if (FileVersion.of(file.stats) !== FileVersion.of(await file.handle.stat()))
      throw new ArchiveChanged(
        "The file changed while it was read. Reload to see the current version.",
      );
    return Response.json(
      {
        type: "bytes",
        size: file.stats.size,
        mtime: file.stats.mtimeMs,
        label: FileSignature.identify(buffer.subarray(0, bytesRead), name)
          .label,
        // A preview-only link previews only what a browser shows; raw bytes are a download.
        head:
          mode === "view"
            ? null
            : Buffer.from(
                buffer.subarray(0, Math.min(bytesRead, wanted.bytes)),
              ).toString("base64"),
      } satisfies FileInspection,
      { headers },
    );
  }
  if (kind.type === "database")
    return Response.json(
      wanted.type === "table"
        ? ({
            type: "table",
            rows: await SqliteContents.rows(file, wanted.name, request.signal),
          } satisfies FileInspection)
        : ({
            type: "database",
            listing: await SqliteContents.tables(file, request.signal),
          } satisfies FileInspection),
      { headers },
    );
  if (kind.type !== "archive" || wanted.type === "table")
    return json(415, "Only archives have entries to list.");
  if (wanted.type === "contents")
    return Response.json(
      {
        type: "archive",
        listing: await ArchiveContents.list(
          file,
          name,
          kind.format,
          request.signal,
        ),
        downloads: mode !== "view",
      } satisfies FileInspection,
      { headers },
    );
  const compressed = await ArchiveContents.single(
    file,
    name,
    kind.format,
    request.signal,
  );
  // A compressed file's inner name comes from its own header, never from the request.
  const entryName = compressed?.name ?? path.posix.basename(wanted.name);
  const inline = wanted.download ? null : inlineType(entryName);
  if (!wanted.download && inline === null)
    return json(415, "Only text and images in an archive can be shown here.");
  // Text shows its first part, as a file's own preview does; all of it is a download.
  const firstBytes =
    inline !== null && FileInspection.entryView(entryName) === "text"
      ? EditLimits.open
      : null;
  const { bytes, complete } =
    compressed === null
      ? await ArchiveContents.entry(
          file,
          wanted.name,
          request.signal,
          firstBytes,
        )
      : await ArchiveContents.decompress(file, request.signal, firstBytes);
  if (
    inline !== null &&
    FileKind.sniff(FileKind.of(entryName), bytes) === FileKind.notText
  )
    return json(
      415,
      "This file is not text, so it cannot be shown here. Download it to open it on your device.",
    );
  return new Response(new Uint8Array(bytes), {
    // More follows that was not read: its whole size is unknown.
    status: complete ? 200 : 206,
    headers: {
      ...headers,
      ...(complete
        ? {}
        : { "Content-Range": `bytes 0-${bytes.byteLength - 1}/*` }),
      "Content-Type": inline ?? "application/octet-stream",
      "Content-Disposition": ContentDisposition.header(
        inline === null ? "attachment" : "inline",
        entryName,
      ),
    },
  });
}

/**
 * The inspect routes, apart from how a request is authorized and which store counts a public
 * link's downloads, so they run in tests without the server's database.
 */
export const InspectRoute = { serve } as const;
