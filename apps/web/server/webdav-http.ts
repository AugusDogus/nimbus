import {
  maxLockSeconds,
  type LockDepth,
  type LockScope,
} from "@nimbus/api/file-mutations";
import {
  DAV,
  child,
  escapeXml,
  maxXmlBytes,
  parseXml,
  serializeXml,
  type XmlElement,
} from "./webdav-xml";

export const allowedMethods = [
  "OPTIONS",
  "GET",
  "HEAD",
  "PROPFIND",
  "PROPPATCH",
  "PUT",
  "MKCOL",
  "DELETE",
  "MOVE",
  "COPY",
  "LOCK",
  "UNLOCK",
];

/** XML responses carry an exact Content-Length; some clients mishandle chunked multistatus. */
export function xmlResponse(
  body: string,
  status = 207,
  extraHeaders?: HeadersInit,
) {
  const text = `<?xml version="1.0" encoding="utf-8"?>${body}`;
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/xml; charset=utf-8");
  headers.set("Content-Length", String(Buffer.byteLength(text)));
  headers.set("Cache-Control", "no-store");
  return new Response(text, { status, headers });
}

export const textResponse = (status: number, message: string) =>
  new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });

/** Read an XML body without buffering more than the size limit. An empty body is null. */
export async function readXml(
  request: Request,
): Promise<
  { ok: true; value: XmlElement | null } | { ok: false; response: Response }
> {
  const tooLarge = {
    ok: false as const,
    response: textResponse(
      413,
      `WebDAV XML bodies are limited to ${maxXmlBytes} bytes.`,
    ),
  };
  if (Number(request.headers.get("content-length") ?? 0) > maxXmlBytes)
    return tooLarge;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxXmlBytes) {
      await reader.cancel();
      return tooLarge;
    }
    chunks.push(chunk.value);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return { ok: true, value: null };
  const parsed = parseXml(text);
  return parsed.ok
    ? { ok: true, value: parsed.value }
    : { ok: false, response: textResponse(400, parsed.error.message) };
}

/**
 * URL parsing splits off a query or fragment, so a Destination or tagged If resource with a raw
 * ? or # would name the parent folder. WebDAV never uses either.
 */
export const hasQueryOrFragment = (url: string) => /[?#]/.test(url);

/** Seconds from a `Timeout` header, capped at the server's maximum. */
export function lockTimeout(header: string | null) {
  for (const value of (header ?? "").split(",").map((part) => part.trim())) {
    if (value.toLowerCase() === "infinite") return maxLockSeconds;
    const seconds = /^Second-(\d+)$/i.exec(value)?.[1];
    if (seconds) return Math.max(1, Math.min(maxLockSeconds, Number(seconds)));
  }
  return maxLockSeconds;
}

/** Unix seconds from rclone's and ownCloud's `X-OC-Mtime` header. */
export function requestedMtime(request: Request) {
  const header = request.headers.get("x-oc-mtime");
  if (header === null || !/^\d{1,12}$/.test(header.trim())) return null;
  return new Date(Number(header.trim()) * 1000);
}

function matchesETag(header: string, tag: string) {
  return (
    header === "*" || header.split(",").some((value) => value.trim() === tag)
  );
}

/** Whether If-Match and If-None-Match allow a write to an item with `tag`, null when missing. */
export function entityTagsHold(request: Request, tag: string | null) {
  const noneMatch = request.headers.get("if-none-match");
  const match = request.headers.get("if-match");
  return !(
    (noneMatch && tag !== null && matchesETag(noneMatch, tag)) ||
    (match && (tag === null || !matchesETag(match, tag)))
  );
}

export function parseLock(info: XmlElement, request: Request) {
  if (info.namespace !== DAV || info.local !== "lockinfo")
    return textResponse(400, "A LOCK body must be a DAV:lockinfo element.");
  const scopeElement = child(info, DAV, "lockscope");
  const scope: LockScope | null =
    scopeElement && child(scopeElement, DAV, "shared")
      ? "shared"
      : scopeElement && child(scopeElement, DAV, "exclusive")
        ? "exclusive"
        : null;
  if (!scope)
    return textResponse(
      400,
      "A LOCK body needs <D:lockscope> with <D:exclusive/> or <D:shared/>.",
    );
  const type = child(info, DAV, "locktype");
  if (!type || !child(type, DAV, "write"))
    return textResponse(
      400,
      "Only write locks are supported. Request <D:write/>.",
    );
  const depthHeader = (
    request.headers.get("depth") ?? "infinity"
  ).toLowerCase();
  if (depthHeader !== "0" && depthHeader !== "infinity")
    return textResponse(400, "LOCK supports Depth: 0 or infinity.");
  const depth: LockDepth = depthHeader;
  const ownerElement = child(info, DAV, "owner");
  const owner = ownerElement
    ? ownerElement.children
        .map((node) =>
          typeof node === "string"
            ? escapeXml(node)
            : serializeXml(node, null, ownerElement.lang),
        )
        .join("")
    : "";
  return { scope, depth, owner };
}

export function microsoftMtime(text: string) {
  const milliseconds = Date.parse(text);
  return Number.isFinite(milliseconds) ? new Date(milliseconds) : null;
}
