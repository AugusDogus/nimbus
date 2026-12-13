import * as Effect from "effect/Effect";
import { io, driveError } from "@nimbus/api/drive-runtime";
import { runWithAuditRequest } from "@nimbus/api/audit";
import { ClientIp, clientIpHeader, type TrustedProxies } from "./client-ip";
import { handleWebDAVEffect } from "./webdav";
import { EventStreams } from "./event-streams";
import { SecurityHeaders, type SecurityMode } from "./security-headers";
import { HttpRoutes } from "./http-routes";
import { AppShell } from "./app-shell";
import { AuthPages } from "./auth-pages";
import { PageBootstrap } from "./page-bootstrap";
import { PageSkeleton } from "./page-skeleton";
import { PublicPages } from "./public-pages";
import { SameSiteRedirect } from "./same-site-redirect";

const textResponse = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });

// The MCP consent page grants access with one click, so no OAuth response may be framed.
const unframeable = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
};

/**
 * Adds `headers` to `response`. Responses from `fetch` and `Response.redirect` have read-only
 * headers, so those are copied; others are changed in place, which keeps file bodies on Bun's
 * zero-copy path.
 */
function withHeaders(
  response: Response,
  headers: Record<string, string>,
  { replace }: { replace: boolean },
) {
  const apply = (target: Headers) => {
    for (const [name, value] of Object.entries(headers))
      if (replace || !target.has(name)) target.set(name, value);
  };
  try {
    apply(response.headers);
    return response;
  } catch {
    const copy = new Headers(response.headers);
    apply(copy);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: copy,
    });
  }
}

export function listen({
  port,
  supervised,
  trustedProxies,
  shell,
  securityMode,
  origin,
}: {
  port: number;
  supervised: boolean;
  trustedProxies: TrustedProxies;
  shell: AppShell;
  securityMode: SecurityMode;
  origin: URL;
}) {
  const routes = HttpRoutes.create({ shell, mode: securityMode });
  const streams = EventStreams.create();
  const commonHeaders = SecurityHeaders.common(securityMode);
  /** WebDAV compares Destination URLs with the request URL, which names the public origin. */
  function webDavRequest(request: Request, url: URL) {
    return new Request(new URL(url.pathname, origin), request);
  }

  const route = Effect.fn("ServerHttp.route")(function* (request: Request) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/dav" || pathname.startsWith("/dav/")) {
      // URL parsing splits off a query or fragment, which would retarget a DELETE or MOVE at the
      // parent folder. WebDAV never uses either, so a raw ? or # is a file name sent unencoded.
      if (/[?#]/.test(request.url))
        return textResponse(
          400,
          "WebDAV request URLs cannot contain ? or #. Nothing was changed. Percent-encode them in file names as %3F and %23.",
        );
      return yield* handleWebDAVEffect(webDavRequest(request, url));
    }
    if (HttpRoutes.owns(pathname)) {
      const handler = routes.find(pathname);
      const response = handler
        ? yield* io("serve HTTP endpoint", () => handler(request))
        : textResponse(
            404,
            `Nothing is served at ${pathname}. Check the address.`,
          );
      if (pathname.startsWith("/oauth/"))
        return withHeaders(response, unframeable, { replace: false });
      // The app compares it with its own, to say when Nimbus was updated while it was open.
      return shell.build && pathname.startsWith("/api/trpc/")
        ? withHeaders(
            response,
            { "Nimbus-Build": shell.build },
            { replace: true },
          )
        : response;
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(`${request.method} is not supported here.`, {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    // In development Vite answers every path, so only documents skip it for the page.
    const page = AppShell.wantsPage(request);
    if (!page || !securityMode.development) {
      const file = yield* io("serve client file", () =>
        shell.file(request, pathname),
      );
      // Fonts load in previews' sandboxed frames too, whose origin is opaque: a font is fetched
      // with CORS, so it needs this to load there. They are the same for everyone.
      if (file && /\.woff2?$/.test(pathname))
        return withHeaders(
          file,
          { "Access-Control-Allow-Origin": "*" },
          { replace: true },
        );
      if (file) return file;
      if (!page) return textResponse(404, `Nothing is served at ${pathname}.`);
    }
    const authPage = yield* AuthPages.renderEffect(
      request,
      url,
      shell,
      securityMode,
    );
    if (authPage?.kind === "redirect")
      return SameSiteRedirect.response(authPage.location);
    if (authPage)
      return AppShell.htmlResponse(request, authPage.html, authPage.headers);
    const publicPage = yield* PublicPages.renderEffect(
      request,
      pathname,
      shell,
      securityMode,
    );
    if (publicPage)
      return AppShell.htmlResponse(
        request,
        publicPage.html,
        publicPage.headers,
      );
    const kind = shell.route(pathname)?.kind ?? null;
    const bootstrap = yield* PageBootstrap.loadEffect(request, kind);
    if (bootstrap.kind === "redirect")
      return SameSiteRedirect.response(bootstrap.location);
    const nonce = SecurityHeaders.nonce();
    return AppShell.htmlResponse(
      request,
      yield* io("render app shell", () =>
        shell.html(nonce, pathname, {
          data: bootstrap.data,
          skeleton: PageSkeleton.markup(
            kind,
            bootstrap,
            pathname,
            request.headers.get("cookie"),
            url.searchParams,
          ),
          requests: bootstrap.requests,
        }),
      ),
      new Headers(SecurityHeaders.document(nonce, securityMode)),
    );
  });

  const server = Bun.serve({
    port,
    hostname: "0.0.0.0",
    // Lets the next server listen on the same port before this one leaves it.
    reusePort: supervised,
    development: false,
    // Bun's maximum. Event streams opt out of the timeout entirely.
    idleTimeout: 255,
    // Uploads stream to disk, so the body size is limited by storage, not memory.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    async fetch(request, server) {
      // Derive the client address once, from the socket and trusted proxies only.
      const ip = ClientIp.resolve(
        server.requestIP(request)?.address,
        request.headers.get("x-forwarded-for") ?? undefined,
        trustedProxies,
      );
      request.headers.set(clientIpHeader, ip);
      const userAgent = request.headers.get("user-agent") ?? undefined;
      const incoming = streams.incoming(request);
      try {
        const response = await runWithAuditRequest({ ip, userAgent }, () =>
          route(incoming).pipe(Effect.mapError(driveError), Effect.runPromise),
        );
        // Only once the answer is an event stream; reading the request stays under the timeout.
        if (EventStreams.untimed(request, response)) server.timeout(request, 0);
        return withHeaders(response, commonHeaders, { replace: true });
      } catch (error) {
        // Query strings and MCP upload link paths carry credentials, so neither is logged.
        console.error(
          `Nimbus request failed: ${request.method} ${new URL(request.url).pathname.replace(/^(\/api\/mcp\/upload\/).*/, "$1…")}`,
          error,
        );
        return withHeaders(
          textResponse(
            500,
            "The request failed. Check the server logs and try again.",
          ),
          commonHeaders,
          { replace: true },
        );
      }
    },
  });
  return {
    server,
    stop() {
      const stopped = server.stop();
      streams.abort();
      return stopped;
    },
  };
}
