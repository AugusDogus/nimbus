import { entryAt, readDirectory } from "@nimbus/api/file-browser";
import { serveFile, servedVersion, serveZip } from "@/server/file-response";
import { httpDriveStore, httpError } from "@/server/http-files";
import { RateLimiter } from "@/server/rate-limit";
import { RequestBody } from "@/server/request-body";
import { DeadShareMessage } from "@/server/dead-share-message";
import {
  SharePasswordAttempts,
  getPublicShare,
  isShareUnlocked,
  shareCookies,
  sharedTarget,
} from "@/server/public-share";
import { SharePolicy } from "@/server/share-policy";
import { archiveAccess } from "@/server/shared-target";

const refuse = (response: Response, status: number, error: string) => {
  void response.body?.cancel();
  return Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store" } },
  );
};

type Context = { params: Promise<{ token: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const { token } = await context.params;
    const url = new URL(request.url);
    const download = url.searchParams.get("download") === "1";
    const bytes = download || url.searchParams.get("preview") === "1";
    const { share, access } = await getPublicShare(token, {
      exhausted: bytes ? "allow" : "refuse",
    });
    if (!isShareUnlocked(share, request))
      return Response.json(
        { passwordRequired: true },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      );
    const scoped = await sharedTarget(
      share,
      access,
      url.searchParams.get("path") ?? "",
    );
    const entry = await entryAt(scoped.target.relative);
    if (bytes) {
      if (share.mode === "view" && (download || entry.type === "dir"))
        return Response.json(
          {
            error:
              "This link allows previews only. Ask the owner for a download link.",
          },
          { status: 403, headers: { "Cache-Control": "no-store" } },
        );
      const response =
        entry.type === "dir"
          ? await serveZip(scoped.target.relative, async () => {
              // The link, its password unlock, its mode and its owner's permissions again,
              // before each file.
              const now = await getPublicShare(token, { exhausted: "allow" });
              return archiveAccess(
                now.share,
                now.access,
                isShareUnlocked(now.share, request),
                url.searchParams.get("path") ?? "",
              );
            })
          : await serveFile(
              request,
              scoped.target.relative,
              scoped.access,
              !download,
              // Only a browser whose proof verifies for the version sent can be served without
              // counting; then every byte sent must belong to that version.
              SharePolicy.servedBody(request, share, scoped.target.relative),
            );
      if (!SharePolicy.permitsResponse(share.mode, response))
        return refuse(
          response,
          403,
          "This file cannot be previewed, and this link allows previews only. Ask the owner for a download link.",
        );
      const relative = scoped.target.relative;
      // Read from the same open file as the bytes, so a proof is checked against what is sent.
      const version = servedVersion(response);
      const exhausted = () => refuse(response, 404, DeadShareMessage.exhausted);
      if (
        SharePolicy.countsAsTransfer(
          request,
          response,
          share,
          relative,
          version,
        )
      ) {
        // Atomic: of two requests for the last download, only one claims it.
        if (!(await httpDriveStore.claimDownload(share.id))) return exhausted();
        if (entry.type === "file")
          SharePolicy.allowContinuation(
            request,
            response,
            share,
            relative,
            version,
          );
      } else if (
        // Only what continues a counted view is served once downloads are used up.
        response.status !== 206 &&
        !SharePolicy.continuesView(
          request,
          response,
          share,
          relative,
          version,
        ) &&
        SharePolicy.availability(share, Date.now()).kind === "exhausted"
      )
        return exhausted();
      return response;
    }
    // Folders first, then files, each by name, as a folder opens in Nimbus by default; the
    // disk's own order means nothing to a visitor.
    const entries =
      entry.type === "dir"
        ? (await readDirectory(entry.path, scoped.access)).sort(
            (a, b) =>
              Number(b.type === "dir") - Number(a.type === "dir") ||
              a.name.localeCompare(b.name),
          )
        : [];
    const relative = (requested: string) =>
      share.path
        ? requested.slice(share.path.length).replace(/^\//, "")
        : requested;
    return Response.json(
      {
        entry: { ...entry, path: relative(entry.path) },
        entries: entries.map((child) => ({
          ...child,
          path: relative(child.path),
        })),
        expiresAt: share.expiresAt,
        mode: share.mode,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return httpError(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const { token } = await context.params;
    const { share } = await getPublicShare(token);
    const read = await RequestBody.read(request, RequestBody.smallJsonBytes);
    if (read.kind === "too_large")
      return RequestBody.tooLargeResponse(read.maxBytes);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      return Response.json(
        { error: "Send the share password as JSON." },
        { status: 400 },
      );
    }
    if (
      !body ||
      typeof body !== "object" ||
      !("password" in body) ||
      typeof body.password !== "string" ||
      body.password.length > 128
    )
      return Response.json(
        { error: "Enter the share password." },
        { status: 400 },
      );
    const { passwordHash } = share;
    if (passwordHash === null)
      return Response.json(
        { unlocked: true },
        { headers: { "Cache-Control": "no-store" } },
      );
    const attempt = await SharePasswordAttempts.begin(token, request);
    if (attempt.kind === "refused")
      return RateLimiter.response(
        attempt.decision,
        "wrong passwords for this link",
      );
    if (!(await Bun.password.verify(body.password, passwordHash))) {
      SharePasswordAttempts.failed(share);
      return Response.json(
        { error: "That password is incorrect. Try again or ask the owner." },
        { status: 401 },
      );
    }
    attempt.succeeded();
    const headers = new Headers({ "Cache-Control": "no-store" });
    for (const cookie of shareCookies({ ...share, passwordHash }))
      headers.append("Set-Cookie", cookie);
    return Response.json({ unlocked: true }, { headers });
  } catch (error) {
    return httpError(error);
  }
}
