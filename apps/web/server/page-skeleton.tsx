import { ListOrder } from "@/app/drive/files/list-order";
import { TrashOrder } from "@/app/drive/trash/trash-order";
import { SearchTitle } from "@/app/drive/search/search-title";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import type { Bootstrap } from "@/client/bootstrap";
import { pageTitles } from "@/app/drive/list-filters";
import { SharedTab } from "@/app/drive/shared/shared-frame";
import {
  FilesSkeleton,
  SettingsSkeleton,
  type FilesPageSkeleton,
} from "@/app/page-skeletons";
import { NavPlace } from "@/app/drive/files/nav-place";
import { ListGrouping } from "@/app/drive/files/list-grouping";
import type { ListingHead } from "@/app/drive/files/loading-skeleton";
import type { UserPreferences } from "@nimbus/api/context";
import { AppFrame } from "@/components/app-frame";
import { PageLayout } from "@/components/page-layout";
import type { FolderHolds } from "./page-bootstrap";
import type { PageKind } from "./route-preloads";

/**
 * A placeholder that only looks like the page: hidden from assistive technology and inert, so
 * its landmarks, labels and links neither speak nor take input before the app replaces it.
 */
const placeholder = (page: ReactNode) =>
  renderToStaticMarkup(
    <div inert aria-hidden="true" data-skeleton="">
      {page}
    </div>,
  );

/** What each files page other than a folder starts with (see `FilesPageSkeleton`). */
const pages = new Map<string, FilesPageSkeleton>([
  ["/trash", "trash"],
  ["/recent", "recent"],
  ["/starred", "starred"],
  ["/search", "search"],
  ["/shared", "shared"],
]);

/**
 * Markup already rendered, by everything it depends on. Few combinations occur, as accounts
 * share sort orders, views and places, so this stays small; it is bounded all the same.
 */
const rendered = new Map<string, string>();
const limit = 256;

function cached(key: string, render: () => ReactNode) {
  const hit = rendered.get(key);
  if (hit !== undefined) return hit;
  const markup = placeholder(render());
  if (rendered.size >= limit) rendered.clear();
  rendered.set(key, markup);
  return markup;
}

/**
 * What heads a page's listing: its columns, and its first group's title where it is grouped, as
 * lists are unless the account says otherwise; search results never are; Trash has its own
 * placeholder.
 */
function headOf(
  shows: FilesPageSkeleton,
  prefs: UserPreferences | undefined,
): ListingHead {
  if (shows === "search") return "columns";
  if (shows === "trash") return "none";
  const grouped = prefs ? ListGrouping.resolve(prefs, shows) === "group" : true;
  return grouped ? "title" : "columns";
}

/**
 * What heads a folder's listing: its columns, and where it is grouped by type and holds both
 * types, its first group's title (see `ListSections.byType`).
 */
const folderHead = (prefs: UserPreferences, holds: FolderHolds): ListingHead =>
  ListGrouping.resolve(prefs, "files") === "group" && holds === "both"
    ? "title"
    : "columns";

export const PageSkeleton = {
  /**
   * The placeholder a page shows until its code runs, or "" for pages without one. Signed-in
   * pages get theirs only once the server has seen a session, so a signed-out visitor never
   * sees signed-in chrome. It shows what the server knows: the account's initial and role, its
   * sort order and view, and which page it is.
   */
  markup(
    kind: PageKind | null,
    /** For a folder, what it holds (see `FolderHolds`); null for other pages. */
    page: { folder: FolderHolds | null; data: Bootstrap },
    pathname: string,
    cookie: string | null,
    /** The address's params: the order a page's sort control shows, and what a search is for. */
    params: URLSearchParams,
  ): string {
    const sort = params.get("sort");
    const { session, prefs, me } = page.data;
    if (!session || (kind !== "files" && kind !== "settings")) return "";
    const account = {
      initial: PageLayout.initial(session.user),
      isAdmin: me?.isAdmin === true,
      sidebar: AppFrame.SidebarChoice.fromCookie(cookie),
    };
    if (kind === "settings")
      return cached(JSON.stringify(["settings", account, pathname]), () => (
        <SettingsSkeleton account={account} path={pathname} />
      ));
    const place = NavPlace.of(pathname);
    if (page.folder !== null && prefs) {
      const head = folderHead(prefs, page.folder);
      return cached(
        JSON.stringify(["folder", account, place, prefs, head]),
        () => (
          <FilesSkeleton
            account={account}
            place={place}
            page={{ kind: "folder", prefs, head }}
          />
        ),
      );
    }
    const shows = pages.get(pathname);
    // A files page this does not know has no placeholder rather than another page's.
    if (shows === undefined) return "";
    const other = {
      kind: "page" as const,
      shows,
      view: prefs?.view ?? "list",
      // Named by the page's own choices, so odd addresses share the default's markup.
      // A search's results are titled by what it looks for.
      title:
        shows === "search"
          ? SearchTitle.of(params.get("q")?.trim() ?? "")
          : pageTitles[shows],
      sort:
        shows === "trash"
          ? TrashOrder.pick(sort ?? undefined).value
          : ListOrder.pick(shows, sort ?? undefined).value,
      tab: SharedTab.of(shows === "shared" ? params.get("tab") : null),
      head: headOf(shows, prefs),
    };
    return cached(JSON.stringify(["page", account, place, other]), () => (
      <FilesSkeleton account={account} place={place} page={other} />
    ));
  },
} as const;
