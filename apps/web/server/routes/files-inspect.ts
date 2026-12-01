import { safePath } from "@nimbus/api/file-operations";
import { httpDriveStore, requestAccess } from "@/server/http-files";
import { InspectRoute } from "@/server/inspect-route";
import {
  getPublicShare,
  isShareUnlocked,
  sharedTarget,
} from "@/server/public-share";

/** What the signed-in caller's file at `?path=` holds: an archive's entries, or its first bytes. */
export async function GET(request: Request) {
  return InspectRoute.serve(
    request,
    async (url) => ({
      access: await requestAccess(request),
      relative: (await safePath(url.searchParams.get("path") ?? "")).relative,
      share: null,
    }),
    httpDriveStore,
  );
}

/** The same for a file at `?path=` inside the public link `token`, under its endpoint for its cookies. */
export async function shareInspect(request: Request, token: string) {
  return InspectRoute.serve(
    request,
    async (url) => {
      // A browser continuing a counted view may read more after the last download is used.
      const { share, access } = await getPublicShare(token, {
        exhausted: "allow",
      });
      if (!isShareUnlocked(share, request))
        return Response.json(
          { error: "Unlock this share with its password to view it." },
          { status: 401, headers: { "Cache-Control": "no-store" } },
        );
      const scoped = await sharedTarget(
        share,
        access,
        url.searchParams.get("path") ?? "",
      );
      return { access: scoped.access, relative: scoped.target.relative, share };
    },
    httpDriveStore,
  );
}
