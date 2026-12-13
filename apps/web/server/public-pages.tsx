import * as Effect from "effect/Effect";
import { io, driveError } from "@nimbus/api/drive-runtime";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { FileRequestUpload } from "@/app/file-request/file-request-upload";
import {
  fileRequestQuery,
  FileRequestResult,
} from "@/app/file-request/file-request-result";
import { PublicShare } from "@/app/share/public-share";
import { publicShareQuery, ShareResult } from "@/app/share/share-result";
import { PublicRoot, publicPageElementId } from "@/client/public-page";
import { inlineJson } from "@/lib/inline-json";
import { createQueryClient } from "@/lib/query-client";
import type { AppShell, PublicPageName } from "./app-shell";
import * as fileRequestRoute from "./routes/file-request";
import * as shareRoute from "./routes/share";
import { SecurityHeaders, type SecurityMode } from "./security-headers";

/** The module of a file's preview, which the share page loads with `import()`. */
const filePreviewModule = "app/drive/files/preview/file-preview.tsx";
/** The module of a folder's item icons, which the share page loads with `import()`. */
const itemIconsModule = "app/drive/files/nimbus-icon.tsx";

/** The token of a public page address, `/<prefix>/<token>`, decoded once as the router did. */
function tokenAt(pathname: string, prefix: string): string | null {
  const match = new RegExp(`^/${prefix}/([^/]+)/?$`).exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** The endpoint's answer to the page's own first request, made in-process with its cookies. */
const call = Effect.fn("PublicPages.call")(function* (
  request: Request,
  path: string,
  handler: (
    request: Request,
    context: { params: Promise<{ token: string }> },
  ) => Promise<Response>,
  token: string,
) {
  const response = yield* io("read public page endpoint", () =>
    handler(
      new Request(new URL(path, request.url), { headers: request.headers }),
      { params: Promise.resolve({ token }) },
    ),
  );
  const body = yield* io<unknown>("read public page response", () =>
    response.json(),
  ).pipe(Effect.orElseSucceed(() => null));
  // Cookies the endpoint sets, such as an uploader's identity, reach the browser with the page.
  return {
    status: response.status,
    body,
    cookies: response.headers.getSetCookie(),
  };
});

/**
 * The public share and upload pages, rendered on the server so a visitor sees them at first
 * paint. Each reads its endpoint in-process with the visitor's request, so expiry, revocation,
 * passwords, limits and rate limits apply exactly as to the browser's own requests: a locked
 * link renders its password form and nothing behind it. The browser hydrates the same
 * components through the page's own entry.
 */
const renderEffect = Effect.fn("PublicPages.render")(function* (
  request: Request,
  pathname: string,
  shell: AppShell,
  mode: SecurityMode,
) {
  const shareToken = tokenAt(pathname, "s");
  if (shareToken !== null) {
    const answer = yield* call(
      request,
      `/api/share/${encodeURIComponent(shareToken)}?path=`,
      shareRoute.GET,
      shareToken,
    );
    const result = ShareResult.fromResponse(answer.status, answer.body);
    const queryClient = createQueryClient();
    queryClient.setQueryData(publicShareQuery(shareToken, "").queryKey, result);
    return yield* pageEffect(
      "share",
      shell,
      mode,
      queryClient,
      answer.cookies,
      {
        data: { token: shareToken, result },
        content: <PublicShare token={shareToken} />,
        // A file's preview code, or a folder's icons' code, comes with the page, which
        // hydrates only once it is here.
        preloads: ShareResult.previewsFile(result)
          ? shell.lazyPreloads(filePreviewModule, "share")
          : ShareResult.listsFolder(result)
            ? shell.lazyPreloads(itemIconsModule, "share")
            : "",
        // Browsers name a printout or a saved page after it. Nothing is named before a
        // locked link is unlocked.
        title: ShareResult.title(result),
      },
    );
  }
  const requestToken = tokenAt(pathname, "r");
  if (requestToken !== null) {
    const answer = yield* call(
      request,
      `/api/file-request/${encodeURIComponent(requestToken)}`,
      fileRequestRoute.GET,
      requestToken,
    );
    const result = FileRequestResult.fromResponse(answer.status, answer.body);
    const queryClient = createQueryClient();
    queryClient.setQueryData(fileRequestQuery(requestToken).queryKey, result);
    return yield* pageEffect(
      "file-request",
      shell,
      mode,
      queryClient,
      answer.cookies,
      {
        data: { token: requestToken, result },
        content: <FileRequestUpload token={requestToken} />,
        title: null,
        preloads: "",
      },
    );
  }
  return null;
});

/**
 * A page rendered from `content` through the template and entry `name`, carrying `data` for
 * the browser to hydrate with, `preloads` for code it loads at once and any `cookies` its first
 * answer set.
 */
const pageEffect = Effect.fn("PublicPages.page")(function* (
  name: PublicPageName,
  shell: AppShell,
  mode: SecurityMode,
  queryClient: ReturnType<typeof createQueryClient>,
  cookies: string[],
  {
    data,
    content,
    title,
    preloads,
  }: {
    data: unknown;
    content: ReactNode;
    title: string | null;
    preloads: string;
  },
) {
  // Waits for lazy parts such as the theme styles, which `renderToString` would leave for the
  // browser, logging a recoverable error as it hydrates. The scripts React adds to put such
  // parts in place before hydration carry the page's nonce, so they run.
  const nonce = SecurityHeaders.nonce();
  const stream = yield* io("render public page", () =>
    renderToReadableStream(
      <PublicRoot queryClient={queryClient}>{content}</PublicRoot>,
      { nonce },
    ),
  );
  yield* io("wait for lazy page content", () => stream.allReady);
  const markup = yield* io("read rendered markup", () =>
    new Response(stream).text(),
  );
  const html = yield* io("compose public page", () =>
    shell.publicHtml(
      name,
      nonce,
      `<script type="application/json" id="${publicPageElementId}" nonce="${nonce}">${inlineJson(data)}</script>${preloads}`,
      markup,
      title,
    ),
  );
  const headers = new Headers(SecurityHeaders.document(nonce, mode));
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return { html, headers };
});

export const PublicPages = {
  renderEffect,
  pageEffect,
  render: (...args: Parameters<typeof renderEffect>) =>
    renderEffect(...args).pipe(Effect.mapError(driveError), Effect.runPromise),
  page: (...args: Parameters<typeof pageEffect>) =>
    pageEffect(...args).pipe(Effect.mapError(driveError), Effect.runPromise),
} as const;
