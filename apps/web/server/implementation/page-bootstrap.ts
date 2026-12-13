import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import { fileHref } from "../../app/drive/files/types";
import { fileListRequest } from "../../lib/file-list-request";
import { folderIconsUrl } from "../../lib/folder-icons";
import { Landing } from "../../lib/landing";
import type { Bootstrap } from "../../client/bootstrap";
import type { FolderHolds, PageBootstrap } from "../contracts/page-bootstrap";
import type { PageKind } from "../route-preloads";
import { signInPath } from "../sign-in-path";

type Read<A> = Effect.Effect<A, DriveFailure>;
type PageData = {
  readonly session: Bootstrap["session"];
  readonly prefs: Read<Required<Bootstrap>["prefs"]>;
  readonly me: Read<Required<Bootstrap>["me"]>;
  readonly icons: Read<Required<Bootstrap>["icons"]>;
  readonly folders: (path: string) => Read<readonly number[]>;
};

export class PageReader extends Context.Service<
  PageReader,
  {
    readonly read: (request: Request) => Read<PageData>;
  }
>()("@nimbus/web/server/implementation/page-bootstrap/PageReader") {}

const holds = Effect.fn("PageBootstrap.holds")(function* (
  page: PageData,
  folder: string,
): Effect.fn.Return<FolderHolds> {
  const folders = yield* page
    .folders(folder)
    .pipe(Effect.orElseSucceed(() => null));
  return folders === null || (folders.includes(1) && folders.includes(0))
    ? "both"
    : "one-type";
});

const folderOf = Effect.fn("PageBootstrap.folderOf")(function* (
  pathname: string,
) {
  if (pathname === "/") return "";
  if (!pathname.startsWith("/browse/") && pathname !== "/browse") return null;
  return yield* check("decode folder path", () =>
    decodeURIComponent(pathname.slice("/browse".length))
      .split("/")
      .filter(Boolean)
      .join("/"),
  ).pipe(Effect.orElseSucceed(() => null));
});

export const load = Effect.fn("PageBootstrap.load")(function* (
  request: Request,
  kind: PageKind | null,
): Effect.fn.Return<PageBootstrap, DriveFailure, PageReader> {
  if (kind === null || kind === "public")
    return { kind: "page", data: {}, requests: [], folder: null };
  const reader = yield* PageReader;
  const page = yield* reader.read(request);
  const { session } = page;
  if (!session) {
    const { pathname, search } = new URL(request.url);
    return {
      kind: "redirect",
      location: signInPath(pathname + search),
    };
  }
  if (kind === "settings")
    return {
      kind: "page",
      data: { session, me: yield* page.me },
      requests: [],
      folder: null,
    };
  if (kind !== "files")
    return { kind: "page", data: { session }, requests: [], folder: null };
  const { pathname, search } = new URL(request.url);
  const folder = yield* folderOf(pathname);
  const [prefs, me, icons, contents] = yield* Effect.all(
    [
      page.prefs,
      page.me,
      page.icons,
      folder === null ? Effect.succeed(null) : holds(page, folder),
    ],
    { concurrency: "unbounded" },
  );
  if (pathname === Landing.PATH)
    return {
      kind: "redirect",
      location: fileHref(Landing.afterSignIn(me)),
    };
  if (pathname === "/home")
    return { kind: "redirect", location: fileHref(me.home ?? "") };
  const home = pathname === "/" ? Landing.rootRedirect(me) : null;
  if (home !== null)
    return { kind: "redirect", location: fileHref(home) + search };
  return {
    kind: "page",
    data: { session, prefs, me, icons },
    folder: contents,
    requests: [
      ...(folder === null
        ? []
        : [
            fileListRequest(
              folder,
              prefs.sortField === "modified" || prefs.sortField === "size",
            ),
          ]),
      ...(icons.manifest === null
        ? []
        : folder === null
          ? [icons.manifest]
          : [folderIconsUrl(icons.manifest, folder)]),
    ],
  };
});
