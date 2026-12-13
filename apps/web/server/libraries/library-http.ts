import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { DeviceRefusal } from "../contracts/library";
import * as Requests from "../implementation/library-requests";
import { runLibrary } from "./library-run";
import { z } from "zod";
import { ClientIp } from "../client-ip";
import { RequestBody } from "../request-body";
import { DevicePairing } from "./device-pairing";
import { ItemKind } from "./item-kind";
import { LibraryAccess, type LibraryScope } from "./library-access";
import { LibraryApiError, noStore } from "./library-api-error";
import type { LibraryContext } from "./library-context";
import { LibraryListing } from "./library-listing";
import { LibraryPosters } from "./library-posters";
import { LibraryThrottle } from "./library-throttle";
import path from "node:path";
import { serveOpened } from "../file-response";
import { LibraryCatalog, type OpenedSource } from "./library-catalog";
import type { LibraryThrottleRule } from "./library-throttle";
import { MediaTickets } from "./media-tickets";
import { Transfers } from "./transfers";
import { PairedDevices, type DeviceAuth } from "./paired-devices";

/**
 * The library API under /api/library/v1, as docs/library-api/openapi.yaml defines it. Every
 * endpoint but pairing start and poll takes the device's bearer token and reaches files only
 * through `LibraryAccess`. Native clients send no Origin; a page on another site is refused.
 */

/** Request bodies are tiny: the contract caps them at 4 KiB. */
const maxBodyBytes = 4 * 1024;

const startBody = z.strictObject({ deviceName: z.string() });
const pollBody = z.strictObject({ deviceCode: z.string().min(1).max(191) });

const json = (
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
) =>
  Response.json(body, {
    status: init.status ?? 200,
    headers: { ...noStore, ...init.headers },
  });

const invalid = (message: string) =>
  LibraryApiError.response({ code: "invalid_request", message });

/** The request's JSON body, parsed by `schema`, or the 400 explaining what was wrong. */
async function readJson<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type))
    return {
      ok: false,
      response: invalid(
        "Send the request body as JSON with Content-Type: application/json.",
      ),
    };
  const body = await RequestBody.read(request, maxBodyBytes).catch(() => null);
  if (body === null)
    return {
      ok: false,
      response: invalid("The request body could not be read. Try again."),
    };
  if (body.kind === "too_large")
    return {
      ok: false,
      response: invalid("The request body is larger than 4 KiB. Send less."),
    };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body.bytes));
  } catch {
    return {
      ok: false,
      response: invalid("The request body is not valid JSON."),
    };
  }
  const result = schema.safeParse(parsed);
  return result.success
    ? { ok: true, value: result.data }
    : {
        ok: false,
        response: invalid(
          `The request body does not match the library API: ${result.error.issues
            .map(
              (issue) => `${issue.path.join(".") || "body"}: ${issue.message}`,
            )
            .join("; ")}.`,
        ),
      };
}

const address = (request: Request) =>
  ClientIp.bucket(ClientIp.fromHeaders(request.headers));

/**
 * Answer a bearer request with `respond`, given its paired device and library scope, or with
 * the response refusing it. Working out an answer can take a while (a library may be scanned),
 * so the device and its library are checked again, synchronously, just before answering: once
 * a Disconnect, a library change or any other revocation has returned, no answer it ends goes
 * out, also from a request that was already under way. A library changed meanwhile is answered
 * afresh, once. Only a successful answer (a 304 included) counts as use of the device, sliding
 * its 30-day idle deadline.
 */
type DeviceRequest = {
  /** Who is asking: by default the bearer token's device. Checked again before answering. */
  identify?: () => DeviceAuth;
  /** The rate limit the request counts against. */
  rule?: LibraryThrottleRule;
  /**
   * Check access again, as a transfer does (see deviceWatch), once the answer is worked out:
   * for item `itemId`, or for the whole library when null. Folder grants can be withdrawn while
   * an answer is worked out without the library itself changing.
   */
  watch?: { itemId: string | null };
};

function asDevice(
  ctx: LibraryContext,
  request: Request,
  respond: Parameters<typeof Requests.asDevice>[1],
  options: DeviceRequest = {},
) {
  return Requests.asDevice(
    {
      identify:
        options.identify ?? (() => PairedDevices.authenticate(ctx, request)),
      rule: options.rule ?? "perDevice",
      watch: options.watch,
    },
    respond,
  );
}

const requestLayer = (ctx: LibraryContext) =>
  Layer.succeed(Requests.DeviceRequests, {
    now: ctx.now,
    epoch: () => io("read device access epoch", () => ctx.drive.accessEpoch()),
    scope: (device) => LibraryAccess.scopeOf(ctx, device),
    hit: (key, rule) => LibraryThrottle.hit([{ key, rule }], ctx.now()),
    byGrant: (id) => PairedDevices.byGrant(ctx, id),
    touch: (device) => PairedDevices.touch(ctx, device),
    version: (id) => LibraryAccess.libraryVersion(ctx, id),
    reaches: (scope, id, source) =>
      source === undefined
        ? LibraryAccess.resolve(ctx, scope, id).ok
        : sameSource(ctx, scope, id, source),
    begin: Transfers.begin,
  });

/**
 * `respond()` with `etag` and private revalidation, or 304 when the client already has it. The
 * request was authorized first, so a 304 is an authorized answer too.
 */
function conditional(request: Request, etag: string, respond: () => Response) {
  const headers = { "Cache-Control": "private, no-cache", ETag: etag };
  const ifNoneMatch = request.headers.get("if-none-match");
  if (
    ifNoneMatch !== null &&
    ifNoneMatch
      .split(",")
      .some(
        (tag) => tag.trim().replace(/^W\//, "") === etag || tag.trim() === "*",
      )
  )
    return new Response(null, { status: 304, headers });
  const response = respond();
  for (const [name, value] of Object.entries(headers))
    response.headers.set(name, value);
  return response;
}

type Endpoint = {
  method: "GET" | "POST";
  handle: (
    ctx: LibraryContext,
    request: Request,
    /** The item id, for endpoints under /items/{id} and /media/{id}. */
    itemId: string,
  ) => Effect.Effect<
    Response,
    DriveFailure | DeviceRefusal,
    Requests.DeviceRequests
  >;
};

const itemNotFound = () =>
  LibraryApiError.response({
    code: "item_not_found",
    message:
      "This item is not in the library any more. Reload the library to see what is there.",
  });

const sourceChanged = () =>
  LibraryApiError.response({
    code: "stream_source_changed",
    message:
      "This file changed since its media address was made. Ask for a new address.",
  });

/** Whether item `itemId` still reaches `scope` as the file `source` that was opened for it. */
function sameSource(
  ctx: LibraryContext,
  scope: LibraryScope,
  itemId: string,
  source: OpenedSource | null,
) {
  const resolved = LibraryAccess.resolve(ctx, scope, itemId);
  return (
    source !== null &&
    resolved.ok &&
    LibraryCatalog.names(resolved.value, source)
  );
}

const closeFile = (file: { handle: { close: () => Promise<void> } }) =>
  io("close library file", () => file.handle.close());
const expiresAt = (ms: number) => new Date(ms).toISOString();

const itemEndpoints: Record<string, Endpoint> = {
  item: {
    method: "GET",
    handle: (ctx, request, itemId) =>
      asDevice(
        ctx,
        request,
        Effect.fn("LibraryHttp.item")(function* (_device, scope) {
          const { item, opened } = yield* LibraryAccess.openItem(
            ctx,
            scope,
            itemId,
          );
          const { stats } = opened;
          yield* closeFile(opened);
          const entry = yield* check("read library item metadata", () =>
            LibraryListing.entry(ctx, scope, {
              ...item,
              version: LibraryCatalog.versionOf(ctx.secret, item.path, stats),
              sizeBytes: stats.size,
            }),
          );
          return entry === null ? itemNotFound() : json(entry);
        }),
        { watch: { itemId } },
      ),
  },
  file: {
    method: "GET",
    handle: (ctx, request, itemId) =>
      asDevice(
        ctx,
        request,
        Effect.fn("LibraryHttp.file")(function* (_device, scope) {
          const { item, opened } = yield* LibraryAccess.openItem(
            ctx,
            scope,
            itemId,
          );
          const served = yield* io("serve library file", () =>
            serveOpened(request, opened, {
              filename: path.posix.basename(item.path),
              etag: `"${LibraryCatalog.versionOf(ctx.secret, item.path, opened.stats)}"`,
              cacheControl: "private, no-cache",
              whole: "exact",
            }),
          );
          return served.kind === "served"
            ? served.response
            : LibraryApiError.response({
                code: "service_unavailable",
                message:
                  "This file changed while Nimbus read it. Try again in a moment.",
                retryAfterSeconds: 1,
              });
        }),
        { rule: "mediaPerDevice" },
      ),
  },
  stream: {
    method: "POST",
    handle: (ctx, request, itemId) =>
      asDevice(
        ctx,
        request,
        Effect.fn("LibraryHttp.stream")(function* (device, scope) {
          if (ctx.origin.kind !== "configured")
            return yield* new DeviceRefusal({
              error: {
                code: "service_unavailable",
                message: ctx.origin.reason,
              },
            });
          const { item, opened } = yield* LibraryAccess.openItem(
            ctx,
            scope,
            itemId,
          );
          yield* closeFile(opened);
          const version = LibraryCatalog.versionOf(
            ctx.secret,
            item.path,
            opened.stats,
          );
          const minted = yield* check("issue library media ticket", () =>
            MediaTickets.mint(ctx, device, itemId, version, null),
          );
          return json(
            {
              url: `${ctx.origin.origin}/api/library/v1/media/${encodeURIComponent(itemId)}?ticket=${minted.ticket}`,
              expiresAt: expiresAt(minted.expiresAt),
            },
            { headers: { "Set-Cookie": minted.setCookie } },
          );
        }),
        { rule: "mintPerDevice" },
      ),
  },
  poster: {
    method: "GET",
    handle(ctx, request, itemId) {
      const width = LibraryPosters.parseWidth(
        new URL(request.url).searchParams.get("w"),
      );
      if (width === null)
        return Effect.succeed(
          invalid("w must be a width in pixels, such as 400, 800 or 1920."),
        );
      return asDevice(
        ctx,
        request,
        (device, scope) => {
          let source: OpenedSource | null = null;
          return Requests.watching(
            scope,
            { kind: "source", itemId, source: () => source },
            Effect.fn("LibraryHttp.poster")(function* (active) {
              const answer = yield* LibraryPosters.respondEffect(
                ctx,
                request,
                device,
                scope,
                itemId,
                width,
              );
              const { response } = answer;
              source = answer.source;
              if (
                response.status >= 400 ||
                ((yield* active.allowed()) === null &&
                  sameSource(ctx, scope, itemId, source))
              )
                return response;
              yield* Requests.cancel(response);
              return itemNotFound();
            }),
          );
        },
        { rule: "posterPerDevice" },
      );
    },
  },
  media: {
    method: "GET",
    handle(ctx, request, itemId) {
      const first = MediaTickets.check(ctx, request, itemId);
      if (!first.ok) return new DeviceRefusal({ error: first.error });
      const { session } = first.grant;
      return asDevice(
        ctx,
        request,
        Effect.fn("LibraryHttp.media")(function* (_device, scope) {
          const { item, opened } = yield* LibraryAccess.openItem(
            ctx,
            scope,
            itemId,
          );
          const version = LibraryCatalog.versionOf(
            ctx.secret,
            item.path,
            opened.stats,
          );
          if (version !== session.version) {
            yield* closeFile(opened);
            return sourceChanged();
          }
          // The file response owns the descriptor and watch after this handoff, including on failure.
          const active = yield* Requests.watch(scope, {
            kind: "source",
            itemId,
            source: () =>
              LibraryCatalog.sourceOf(ctx.secret, item, opened.stats),
          }).pipe(Effect.tapError(() => closeFile(opened)));
          const served = yield* io("serve library media", () =>
            serveOpened(request, opened, {
              filename: path.posix.basename(item.path),
              etag: `"${version}"`,
              cacheControl: "private, no-store",
              watch: {
                allowed: () => runLibrary(active.allowed()),
                done: active.done,
              },
            }),
          );
          if (served.kind === "served") return served.response;
          if (served.kind === "changed") return sourceChanged();
          return LibraryApiError.response({
            code: "token_revoked",
            message: served.reason,
          });
        }),
        {
          rule: "mediaPerDevice",
          identify: () => {
            const checked = MediaTickets.check(ctx, request, itemId);
            return checked.ok
              ? { ok: true, device: checked.grant.device }
              : checked;
          },
        },
      );
    },
  },
};

/** The endpoint at `endpoint`, below /api/library/v1/, with its item id, or null. */
function route(endpoint: string): { found: Endpoint; itemId: string } | null {
  const fixed = Object.hasOwn(endpoints, endpoint)
    ? endpoints[endpoint]
    : undefined;
  if (fixed) return { found: fixed, itemId: "" };
  const [first, itemId, rest, ...more] = endpoint.split("/");
  if (itemId === undefined || itemId === "" || more.length) return null;
  const name =
    first === "items"
      ? rest === undefined
        ? "item"
        : rest === "file" || rest === "stream" || rest === "poster"
          ? rest
          : null
      : first === "media" && rest === undefined
        ? "media"
        : null;
  const found = name === null ? undefined : itemEndpoints[name];
  return found ? { found, itemId } : null;
}

const endpoints: Record<string, Endpoint> = {
  "pair/start": {
    method: "POST",
    handle: Effect.fn("LibraryHttp.start")(function* (
      ctx: LibraryContext,
      request: Request,
    ) {
      const body = yield* io("read pairing request", () =>
        readJson(request, startBody),
      );
      if (!body.ok) return body.response;
      const name = DevicePairing.parseDeviceName(body.value.deviceName);
      if (!name.ok) return yield* new DeviceRefusal({ error: name.error });
      return json(
        yield* DevicePairing.startEffect(ctx, name.value, address(request)),
      );
    }),
  },
  "pair/poll": {
    method: "POST",
    handle: Effect.fn("LibraryHttp.poll")(function* (
      ctx: LibraryContext,
      request: Request,
    ) {
      const body = yield* io("read device poll", () =>
        readJson(request, pollBody),
      );
      if (!body.ok) return body.response;
      return json(
        yield* DevicePairing.pollEffect(
          ctx,
          body.value.deviceCode,
          address(request),
        ),
      );
    }),
  },
  me: {
    method: "GET",
    handle: (ctx, request) =>
      asDevice(ctx, request, (device, { library }) =>
        Effect.succeed(
          json({
            deviceName: device.name,
            library: { id: library.id, title: library.title },
          }),
        ),
      ),
  },
  library: {
    method: "GET",
    handle(ctx, request) {
      const requested = new URL(request.url).searchParams.get("kinds");
      const kinds = requested === null ? null : ItemKind.parseList(requested);
      if (kinds === null && requested !== null)
        return Effect.succeed(
          invalid(
            "kinds must be a comma-separated list of video, audio, image, document and other.",
          ),
        );
      return asDevice(
        ctx,
        request,
        (_device, scope) =>
          LibraryListing.read(ctx, scope, kinds).pipe(
            Effect.map((listing) =>
              conditional(request, listing.etag, () => json(listing.body)),
            ),
          ),
        { watch: { itemId: null } },
      );
    },
  },
};

/** Whether a browser page on another site sent this request. Native clients send no Origin. */
function foreignPage(ctx: LibraryContext, request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return true;
  const from = request.headers.get("origin");
  return (
    from !== null &&
    (ctx.origin.kind !== "configured" || from !== ctx.origin.origin)
  );
}

export const LibraryHttp = {
  /** Serve `endpoint`, the path below /api/library/v1/. */
  async handle(ctx: LibraryContext, request: Request, endpoint: string) {
    const matched = route(endpoint);
    if (!matched)
      return LibraryApiError.response({
        code: "not_found",
        message: "There is no library API endpoint at this address.",
      });
    const { found, itemId } = matched;
    const method = request.method === "HEAD" ? "GET" : request.method;
    if (method !== found.method)
      return LibraryApiError.response(
        {
          code: "method_not_allowed",
          message: `Use ${found.method} for this endpoint.`,
        },
        { Allow: found.method === "GET" ? "GET, HEAD" : found.method },
      );
    if (foreignPage(ctx, request))
      return LibraryApiError.response({
        code: "forbidden_origin",
        message: "The library API does not answer web pages on other sites.",
      });
    try {
      return await found.handle(ctx, request, itemId).pipe(
        Effect.provide(requestLayer(ctx)),
        Effect.catchTags({
          DeviceRefusal: ({ error }) =>
            Effect.succeed(LibraryApiError.response(error)),
        }),
        runLibrary,
      );
    } catch (error) {
      // Names only: errors can carry query parameters, token hashes or paths.
      // The endpoint's shape only: item ids are opaque, and query strings may hold credentials.
      console.error(
        `[library-api] ${itemId ? endpoint.replace(itemId, "{id}") : endpoint} failed: ${error instanceof Error ? error.name : typeof error}`,
      );
      return LibraryApiError.response({
        code: "service_unavailable",
        message:
          "Nimbus could not complete this request. Nothing was changed. Try again in a moment.",
        retryAfterSeconds: 5,
      });
    }
  },
} as const;
