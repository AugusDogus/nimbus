import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { refused } from "../implementation/appearance";
import { runLibrary } from "./runtime";
import * as OpenVsx from "../implementation/open-vsx";

/**
 * The server's own Open VSX client for file icon themes. Browsers never fetch icon themes; the
 * server does, from one registry (Open VSX, or `NIMBUS_OPEN_VSX_URL` for tests and mirrors),
 * following redirects only to that registry and its download host, with every response capped.
 * The client never supplies a URL: it names an extension, and the server looks it up.
 */
export type OpenVsxResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const defaultRegistry = "https://open-vsx.org";
/** Open VSX answers downloads with a redirect to its content host. */
const contentHosts: Record<string, string[]> = {
  "open-vsx.org": ["openvsx.eclipsecontent.org"],
};

function registry(): URL | null {
  try {
    const url = new URL(process.env.NIMBUS_OPEN_VSX_URL || defaultRegistry);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
      return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

const badRegistry =
  "NIMBUS_OPEN_VSX_URL is not an https address, so Nimbus will not contact it for icon themes. Fix or unset it and restart the server.";
const unreachable =
  "Open VSX could not be reached from the Nimbus server. Check the server's internet connection and try again. Your icon sets are unchanged.";

async function request(
  url: URL,
  limit: number,
  signal?: AbortSignal,
): Promise<OpenVsxResult<Uint8Array>> {
  const base = registry();
  if (!base) return { ok: false, error: badRegistry };
  const allowed = new Set([base.host, ...(contentHosts[base.hostname] ?? [])]);
  let current = url;
  try {
    for (let hop = 0; hop < 4; hop++) {
      if (
        !allowed.has(current.host) ||
        (current.protocol !== base.protocol && current.protocol !== "https:") ||
        current.username ||
        current.password
      )
        return {
          ok: false,
          error: `Open VSX sent the download to ${current.host}, which Nimbus does not fetch from. Nothing was installed.`,
        };
      const response = await fetch(current, {
        redirect: "manual",
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(30_000),
        ]),
        headers: { Accept: "application/json, application/octet-stream" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) break;
        current = new URL(location, current);
        continue;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return {
          ok: false,
          error:
            response.status === 404
              ? "Open VSX has no such extension or file. Search again and retry."
              : `Open VSX could not complete the request (HTTP ${response.status}). Try again shortly.`,
        };
      }
      const declared = Number(response.headers.get("content-length"));
      if (declared > limit) {
        await response.body.cancel();
        return { ok: false, error: tooLarge(limit) };
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > limit) return { ok: false, error: tooLarge(limit) };
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true, value: bytes };
    }
    return {
      ok: false,
      error: "Open VSX redirected too many times. Try again shortly.",
    };
  } catch {
    return { ok: false, error: unreachable };
  }
}

const tooLarge = (limit: number) =>
  `The Open VSX download is larger than ${Math.round(limit / 1024 / 1024)} MB, the most Nimbus accepts for an icon theme. Nothing was installed.`;

const path = (...parts: string[]) => {
  const base = registry();
  return base
    ? new URL(
        `${base.pathname.replace(/\/$/, "")}/api/${parts.map(encodeURIComponent).join("/")}`,
        base,
      )
    : null;
};

const registryLayer = Layer.succeed(OpenVsx.Registry, {
  path: (...parts) => {
    const url = path(...parts);
    return url ? Effect.succeed(url) : refused(badRegistry);
  },
  request: (url, limit, signal) =>
    Effect.promise((cancel) =>
      request(url, limit, signal ? AbortSignal.any([cancel, signal]) : cancel),
    ).pipe(
      Effect.flatMap((response) =>
        response.ok ? Effect.succeed(response.value) : refused(response.error),
      ),
    ),
  sha256: (bytes) => createHash("sha256").update(bytes).digest("hex"),
});

const searchEffect = (...args: Parameters<typeof OpenVsx.search>) =>
  OpenVsx.search(...args).pipe(Effect.provide(registryLayer));
const downloadEffect = (...args: Parameters<typeof OpenVsx.download>) =>
  OpenVsx.download(...args).pipe(Effect.provide(registryLayer));

export type OpenVsxIconExtension = Effect.Success<
  ReturnType<typeof searchEffect>
>[number];
export type DownloadedExtension = Effect.Success<
  ReturnType<typeof downloadEffect>
>;

export const OpenVsxClient = {
  searchEffect,
  downloadEffect,
  search: (...args: Parameters<typeof searchEffect>) =>
    runLibrary(searchEffect(...args)),
  download: (...args: Parameters<typeof downloadEffect>) =>
    runLibrary(downloadEffect(...args)),
} as const;
