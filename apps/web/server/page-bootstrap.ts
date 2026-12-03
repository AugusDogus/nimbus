import { createContext } from "@nimbus/api/context";
import { sessionReader } from "@/lib/auth";
import { fileHref } from "@/app/drive/files/types";
import { fileListInput, fileListRequest } from "@/lib/file-list-request";
import { folderIconsUrl } from "@/lib/folder-icons";
import { Landing } from "@/lib/landing";
import { parseSignedIn } from "@/lib/session-query";
import type { Bootstrap } from "@/client/bootstrap";
import { preferencesStore } from "./preferences";
import type { PageKind } from "./route-preloads";
import { driveStore } from "./services";
import { signInPath } from "./sign-in-path";
import { createWebCaller } from "./web-router";

/**
 * What the server sends with a page, decided before any app code runs: signed-in pages without
 * a session go straight to sign-in, as the server-rendered pages did; others carry the data
 * their first render needs.
 */
export type PageBootstrap =
  | { kind: "redirect"; location: string }
  | {
      kind: "page";
      data: Bootstrap;
      requests: string[];
      /** For a folder, what it holds; null for other pages. */
      folder: FolderHolds | null;
    };

/**
 * What a folder holds, as far as its placeholder needs to know: folders and files both, which a
 * listing grouped by type titles as two groups, or one type only, which it leaves untitled (see
 * `ListSections.byType`).
 */
export type FolderHolds = "both" | "one-type";

const signedInKinds = new Set<PageKind>(["files", "settings", "signed-in"]);

/** The request's tRPC caller and its signed-in account, if any, read once per page. */
async function forRequest(request: Request) {
  const context = await createContext({
    auth: sessionReader,
    headers: request.headers,
    preferences: preferencesStore,
    drive: driveStore,
  });
  return {
    caller: createWebCaller(context),
    session: signedIn(context.session),
  };
}

/**
 * What `folder` holds, from the same listing the page requests, with the same access checks, so
 * it says nothing of a folder the account may not list. Without sizes and dates, that listing is
 * one read of the folder.
 */
async function holds(
  caller: ReturnType<typeof createWebCaller>,
  folder: string,
): Promise<FolderHolds> {
  try {
    const { folders } = await caller.files.list(fileListInput(folder, false));
    return folders.includes(1) && folders.includes(0) ? "both" : "one-type";
  } catch {
    // The page's own listing fails too and says why; meanwhile, the common case.
    return "both";
  }
}

/** The signed-in account in the shape the app's session query returns. */
const signedIn = (session: unknown): Bootstrap["session"] =>
  parseSignedIn(session) ?? undefined;

/**
 * The folder a file browser address shows, decoded as the router decodes it, or null for file
 * browser pages that are not a folder, such as Recent.
 */
function folderOf(pathname: string): string | null {
  if (pathname === "/") return "";
  if (!pathname.startsWith("/browse/") && pathname !== "/browse") return null;
  try {
    return decodeURIComponent(pathname.slice("/browse".length))
      .split("/")
      .filter(Boolean)
      .join("/");
  } catch {
    return null;
  }
}

export const PageBootstrap = {
  forRequest,

  async load(request: Request, kind: PageKind | null): Promise<PageBootstrap> {
    if (kind === null || !signedInKinds.has(kind))
      return { kind: "page", data: {}, requests: [], folder: null };
    const { caller, session } = await forRequest(request);
    if (!session) {
      const { pathname, search } = new URL(request.url);
      return {
        kind: "redirect",
        location: signInPath(pathname + search),
      };
    }
    // Settings show their Administration pages to administrators, as their skeleton does.
    if (kind === "settings")
      return {
        kind: "page",
        data: { session, me: await caller.access.me() },
        requests: [],
        folder: null,
      };
    if (kind !== "files")
      return { kind: "page", data: { session }, requests: [], folder: null };
    const { pathname, search } = new URL(request.url);
    const folder = folderOf(pathname);
    const [prefs, me, icons, contents] = await Promise.all([
      caller.prefs.get(),
      caller.access.me(),
      caller.appearance.icons(),
      folder === null ? null : holds(caller, folder),
    ]);
    // Where an account starts is answered here, so the page never shows the wrong folder first.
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
      // A listing waits for its icons, so they load beside it: a folder's from its own icons
      // response, which says what each entry resolves to, so the icon set's manifest loads only
      // after it; other pages' from the manifest.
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
  },
} as const;
