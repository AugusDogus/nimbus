import path from "node:path";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import { view, type Authorization } from "./implementation/preview-views";
import { previewRoute } from "./preview-route";
export type { Authorized } from "./implementation/preview-views";
import { FileKind } from "@/lib/file-kind";
import { PdfPages } from "@/lib/pdf-pages";
import { DeadShareMessage } from "@/server/dead-share-message";
import { httpError } from "@/server/http-error";
import {
  PdfChanged,
  PdfRender,
  PdfRenderEffects,
  PdfRenderFailed,
  PdfRenderUnavailable,
} from "@/server/pdf-render";

/**
 * A PDF's pages for browsers without a PDF viewer: `?path=` alone answers with its page count
 * and sizes, and `&page=<n>&width=<px>` with one page as a JPEG image.
 */
type Target = { type: "pages" } | { type: "page"; page: number; width: number };

function target(url: URL): Target | null {
  const page = url.searchParams.get("page");
  const width = url.searchParams.get("width");
  if (page === null && width === null) return { type: "pages" };
  const number = Number(page);
  const pixels = Number(width);
  return Number.isSafeInteger(number) &&
    number >= 1 &&
    number <= PdfPages.maxPages &&
    PdfPages.isWidth(pixels)
    ? { type: "page", page: number, width: pixels }
    : null;
}

const json = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store" } },
  );

/** Bumped when pages are drawn differently, so browsers replace the images they keep. */
const pageFormat = 2;

// Revalidated on every use like thumbnails, so each view is permission checked, while an
// unchanged page costs a 304 without rendering it again.
const imageHeaders = (etag: string) => ({
  ETag: etag,
  "Cache-Control": "private, no-cache",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
});

/**
 * The answer to a render: `render`'s response, or why it could not be drawn, such as a damaged
 * file, a full render queue, or a version changed while it was read. Only a request that left
 * gets no answer.
 */
function rendered(
  request: Request,
  render: Effect.Effect<Response, DriveFailure>,
) {
  return render.pipe(
    Effect.catch((failure) => {
      const error = failure.cause;
      if (error instanceof DOMException && error.name === "AbortError")
        return failure;
      return Effect.sync(() => renderFailure(request, error));
    }),
  );
}

function renderFailure(request: Request, error: unknown) {
  if (error instanceof PdfRenderUnavailable) return json(501, error.message);
  if (error instanceof PdfChanged) return json(409, error.message);
  if (error instanceof PdfRenderFailed) {
    console.warn(
      `Nimbus could not render a PDF for ${new URL(request.url).search}. The file is unchanged; the visitor can still open or download it.`,
      error,
    );
    return json(
      422,
      "Nimbus could not render this PDF's pages. It may be damaged, password protected or too complex. Open it in a new tab or download it instead.",
    );
  }
  return httpError(error);
}

/**
 * Every refusal comes before Poppler starts, a render slot is taken or a download is counted:
 * the request's own mistakes, access, the file's kind, a public link's proof and download
 * limit, a server without Poppler, and HEAD, which renders nothing and counts nothing. The PDF
 * is opened once; its version, the proof checked, the tags sent and the bytes Poppler reads all
 * come from that one descriptor. A counted view is charged only when it answers with the pages:
 * every other outcome, including a request that leaves, gives the download back.
 */
const pages = Effect.fn("PdfPagesRoute.pages")(function* (
  request: Request,
  authorize: Authorization,
) {
  const url = new URL(request.url);
  const wanted = target(url);
  if (!wanted)
    return json(
      400,
      `Ask for a page from 1 to ${PdfPages.maxPages} at a width of ${PdfPages.widths.join(", ")} pixels.`,
    );
  const authorized = yield* authorize(url);
  if (authorized instanceof Response) return authorized;
  return yield* view(
    request,
    authorized,
    () =>
      FileKind.of(path.basename(authorized.relative)).type === "pdf"
        ? null
        : json(415, "Only PDF files have rendered pages."),
    ({ file, version, charge }) => {
      if (wanted.type === "page") {
        if (charge !== "none")
          return json(403, "Reload the page to view this PDF.");
        const pageTag = `"${version}-${pageFormat}-${wanted.page}-${wanted.width}"`;
        const headers = {
          ...imageHeaders(pageTag),
          "Content-Type": "image/jpeg",
        };
        if (
          request.method === "HEAD" ||
          request.headers.get("if-none-match") === pageTag
        )
          return new Response(null, {
            status: request.method === "HEAD" ? 200 : 304,
            headers,
          });
        return rendered(
          request,
          PdfRenderEffects.page(
            file,
            wanted.page,
            wanted.width,
            request.signal,
          ).pipe(
            Effect.map(
              (body) => new Response(new Uint8Array(body), { headers }),
            ),
          ),
        );
      }
      if (charge === "exhausted") return json(404, DeadShareMessage.exhausted);
      if (!PdfRender.available())
        return json(
          501,
          "This server cannot render PDF pages. Open the PDF in a new tab or download it instead.",
        );
      const headers = { "Cache-Control": "no-store", ETag: `"${version}"` };
      if (request.method === "HEAD")
        return new Response(null, {
          headers: { ...headers, "Content-Type": "application/json" },
        });
      return rendered(
        request,
        PdfRenderEffects.info(file, request.signal).pipe(
          Effect.map((info) =>
            Response.json({ ...info, version } satisfies PdfPages, { headers }),
          ),
        ),
      );
    },
    json,
  );
});

export const PdfPagesRoute = { ...previewRoute(pages), json } as const;
