import * as Effect from "effect/Effect";
import { check, DriveRefusal, resolve } from "@nimbus/api/drive-runtime";
import { requestAccessEffect } from "../http-files";
import { linksLayer } from "../link-access";
import { download, stillOpens } from "../implementation/links";
import { isShareUnlocked, sharedTargetEffect } from "../public-share";

export const signedIn = (request: Request) =>
  Effect.fn("PreviewAccess.signedIn")(function* (url: URL) {
    const access = yield* requestAccessEffect(request);
    const { relative } = yield* resolve(url.searchParams.get("path") ?? "");
    return { access, relative, share: null } as const;
  });

export const shared = (
  request: Request,
  token: string,
  kind: "thumbnail" | "view",
) =>
  Effect.fn("PreviewAccess.shared")(function* (url: URL) {
    const { share, access, open } = yield* download(
      token,
      kind === "thumbnail" ? "refuse" : "allow",
    ).pipe(Effect.provide(linksLayer));
    if (
      !(yield* check("verify share password", () =>
        isShareUnlocked(share, request),
      ))
    )
      return kind === "thumbnail"
        ? Response.json(
            {
              error: "Unlock this share with its password to view thumbnails.",
            },
            { status: 401 },
          )
        : Response.json(
            { error: "Unlock this share with its password to view it." },
            { status: 401, headers: { "Cache-Control": "no-store" } },
          );
    const scoped = yield* sharedTargetEffect(
      share,
      open,
      access,
      url.searchParams.get("path") ?? "",
    );
    if (scoped.place.kind === "items")
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message: "Choose one of the link's files to preview.",
      });
    return {
      access: scoped.access,
      relative: scoped.place.target.relative,
      share,
      held: stillOpens(token, scoped.place.within).pipe(
        Effect.provide(linksLayer),
      ),
    };
  });
