import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { SearchX } from "lucide-react";
import { Link } from "@/components/link";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { trpc } from "@/lib/trpc";
import { EntryColumns } from "../files/entry-columns";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { TransferDialog } from "../files/entry-dialogs";
import { EntriesView } from "../files/entries-view";
import type { FileEntry } from "../files/types";
import type { EntrySection } from "../files/entry-layout";
import {
  useClashChoices,
  useClashHandoff,
  useEntryDialog,
} from "../files/use-entry-dialog";
import { useFileActions } from "../files/use-file-actions";
import { useFileDrag } from "../files/use-file-drag";
import { FolderLink } from "../files/folder-link";
import { PaneLinks } from "../files/pane-links";
import { SplitLayout } from "../files/split-layout";
import { SplitAddress, useCarriedSplit } from "../files/split/split-address";
import { FileName } from "@/components/file-name";
import { Highlighted, Location } from "./highlight";
import { SearchTitle } from "./search-title";
import { PageLayout } from "@/components/page-layout";
import { useSearch, type SearchResultEntry } from "./use-search";
import {
  useContentSearch,
  type ContentResultEntry,
} from "./use-content-search";
import { Device } from "@/lib/device";
import { DriveRoot } from "@nimbus/api/drive-root";
import { EntrySkeleton } from "../files/loading-skeleton";
import { ListOrder } from "../files/list-order";
import { useListFilters } from "../list-filters";
import { EmptyListing } from "../files/empty-listing";
import { FiltersRow } from "../files/filters-row";
import { FolderCard, useBackOnly, useToolbarSlot } from "../files/folder-card";

const PAGE = 200;
/** Matches inside files loaded at once (use-content-search.ts). */
const TEXT_PAGE = 50;
/**
 * List rows of files found by their words: the name's line, then a line of their text below
 * 768 px two (`Device.useNarrow`, as `md:` in the row's classes).
 */
const textRow = { wide: 60, narrow: 76 } as const;
/**
 * The most matches an order other than relevance sorts. Sorting needs every match, not the
 * pages shown so far, so they all load first; past this many, the search should be narrowed.
 */
const sortCap = 2000;
const count = new Intl.NumberFormat();

/** How a result was found: by its name, with its matches marked, or by its words. */
type Found =
  | { kind: "name"; entry: SearchResultEntry }
  | { kind: "text"; entry: ContentResultEntry };

const highlightOf = (found: Found | undefined) =>
  found?.kind === "name" ? found.entry.highlight : null;

export function SearchResultsPage({
  query,
  sort,
}: {
  query: string;
  /** The address's order, absent for relevance. */
  sort: string | undefined;
}) {
  const search = useSearch(query, PAGE);
  // After the names, so typing stays as quick and the two never share a request.
  const content = useContentSearch(query, search.named);
  const narrow = Device.useNarrow();
  const { order, prefs, filters } = useListFilters("search", sort);
  const view = prefs.view;
  // An order of its own needs every match. Until they have all loaded, or where there are too
  // many to load, the results stay in relevance order and the page says why.
  const sorting = order.by.kind !== "kept";
  const tooMany =
    sorting && search.total !== null && search.total.count > sortCap;
  const gathering = sorting && !tooMany && search.more;
  const exact = search.total?.exact === true;
  const { loadingMore, loadMore, problem } = search;
  useEffect(() => {
    if (gathering && exact && !loadingMore && !problem) loadMore();
  }, [gathering, exact, loadingMore, problem, loadMore, search.entries.length]);
  const shownOrder = gathering || tooMany ? ListOrder.defaults.search : order;
  // A file found by its name and by its words shows once, among the names.
  const textEntries = useMemo(() => {
    const named = new Set(search.entries.map((entry) => entry.path));
    return content.entries.filter((entry) => !named.has(entry.path));
  }, [search.entries, content.entries]);
  const byPath = useMemo(
    () =>
      new Map<string, Found>([
        ...textEntries.map((entry): [string, Found] => [
          entry.path,
          { kind: "text", entry },
        ]),
        ...search.entries.map((entry): [string, Found] => [
          entry.path,
          { kind: "name", entry },
        ]),
      ]),
    [search.entries, textEntries],
  );
  // Stable while the results are, so memoized rows re-render only when their own data changes.
  const renderName = useCallback(
    (entry: FileEntry, view: "list" | "grid") => {
      const found = byPath.get(entry.path);
      const hit = found?.kind === "name" ? found.entry : null;
      const place = (
        <Location path={entry.path} ranges={hit?.highlight.folder ?? []} />
      );
      // The name, and below 768 px where it is after it, in the space the name leaves; from
      // 768 px the Location column says where it is.
      const line = (
        <span className="flex min-w-0 items-baseline">
          <FileName name={entry.name} marks={hit?.highlight.name} />
          <span className="ml-2 min-w-0 flex-1 truncate text-xs text-muted-foreground md:hidden">
            {place}
          </span>
        </span>
      );
      // A file found by its words: the line of its text that has them, under its name.
      if (found?.kind === "text" && view === "list")
        return (
          <>
            {line}
            <span className="mt-0.5 line-clamp-2 whitespace-normal text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere] md:line-clamp-1">
              <Highlighted
                text={found.entry.snippet.text}
                ranges={found.entry.snippet.ranges}
                markClassName="text-foreground"
              />
            </span>
          </>
        );
      // A card's two lines: the name on one and its folder on the next, so a long folder never
      // pushes the name out.
      return view === "grid" ? (
        <>
          <span className="block">
            <FileName name={entry.name} marks={hit?.highlight.name} />
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {place}
          </span>
        </>
      ) : (
        line
      );
    },
    [byPath],
  );
  // Search results are never grouped: a list view always shows their columns.
  const columns = useMemo(
    (): EntryColumns => ({
      location: {
        kind: "drawn",
        cell: (entry) => (
          <Location
            path={entry.path}
            ranges={highlightOf(byPath.get(entry.path))?.folder ?? []}
            folderOnly
          />
        ),
      },
      when: { kind: "modified" },
      // Its rows name every item's folder already, with its matches marked.
      phone: "none",
    }),
    [byPath],
  );
  const top = useQuery(trpc.access.me.queryOptions()).data?.top ?? "";
  const [now] = useState(() => Date.now());
  const details = useMemo(
    () => EntryColumns.details(columns, { top, repeated: new Set(), now }),
    [columns, top, now],
  );
  const clashHandoff = useClashHandoff();
  const actions = useFileActions({
    currentPath: "",
    includeStats: true,
    onClashes: clashHandoff.onClashes,
  });
  const drag = useFileDrag(actions);
  const {
    selection: dialog,
    select: onDialog,
    offer,
  } = useEntryDialog("search", actions.recordVisit);
  useClashChoices(clashHandoff, offer);
  const title = SearchTitle.of(query);
  // Typo and abbreviation matches always rank last, so a heading can separate them.
  // Sorted within each: similar names stay below the matches themselves, in any order.
  const sections = useMemo(() => {
    const similar = search.entries.findIndex(
      (entry) => entry.match === "fuzzy",
    );
    const names: EntrySection<FileEntry>[] = (
      similar < 0
        ? [{ title: "", entries: search.entries }]
        : [
            { title: "", entries: search.entries.slice(0, similar) },
            { title: "Similar names", entries: search.entries.slice(similar) },
          ]
    ).filter((section) => section.entries.length > 0);
    // Files found by their words follow the names, headed apart when both are shown.
    const both = names.length > 0 && textEntries.length > 0;
    return [
      ...names.map((section, index) =>
        both && index === 0 && section.title === ""
          ? { ...section, title: "Names" }
          : section,
      ),
      ...(textEntries.length > 0
        ? [
            {
              title: both ? "Inside files" : "",
              entries: textEntries,
              listHeight: narrow ? textRow.narrow : textRow.wide,
            },
          ]
        : []),
    ].map((section) => ({
      ...section,
      entries: ListOrder.apply(section.entries, shownOrder),
    }));
  }, [search.entries, textEntries, shownOrder, narrow]);
  const total = search.total;
  const shown = search.entries.length + textEntries.length;
  const more = search.more || content.more;
  // Text matches also found by name are counted once, as far as they have loaded.
  const matches =
    total === null
      ? null
      : {
          count:
            total.count +
            content.total -
            (content.entries.length - textEntries.length),
          exact: total.exact && content.settled,
        };
  const failure = search.problem ?? content.problem;
  const retry = search.problem ? search.retry : content.retry;
  // Names load first, then the files found by their words.
  const showMore = search.more
    ? {
        count: Math.min(PAGE, (total?.count ?? 0) - search.entries.length),
        ready: total?.exact === true && !search.loadingMore,
        load: search.loadMore,
      }
    : {
        count: Math.min(TEXT_PAGE, content.total - content.entries.length),
        ready: !content.loadingMore,
        load: content.loadMore,
      };
  const loadingAny = search.loadingMore || content.loadingMore;
  // Searched from a split view: folders opened from here go to its active pane.
  const split = useCarriedSplit();
  const links = useMemo(
    () => (split ? SplitAddress.paneLinks(split, split.layout.active) : null),
    [split],
  );
  const moves = useBackOnly();
  const { toolbarRef, selectionSlot, attach } = useToolbarSlot();
  const body = (
    <div className="space-y-6">
      {split && (
        <p className="text-pretty text-sm text-muted-foreground">
          Folders open in the {split.layout.active} pane of your split view.{" "}
          <FolderLink
            path={SplitLayout.activePath(split.left, split.layout)}
            className="font-medium text-foreground underline-offset-4 hover:underline"
          >
            Back to split view
          </FolderLink>
        </p>
      )}
      <TransferDialog
        dialog={dialog}
        actions={actions}
        onClose={() => onDialog(null)}
      />
      {(search.pending || !search.settled || !content.settled) &&
      query &&
      !shown &&
      !failure ? (
        <EntrySkeleton view={view} head="columns" />
      ) : shown ? (
        <EntriesView
          view={view}
          sections={sections}
          actions={actions}
          drag={drag}
          restoreKey={`search:${query}:${view}`}
          label={title}
          toolbarRef={toolbarRef}
          selectionSlot={selectionSlot}
          renderName={renderName}
          listColumns={{
            header: (
              <EntryColumns.Header columns={columns} sort={filters.sort} />
            ),
            details,
          }}
          dialog={dialog}
          onDialog={onDialog}
        />
      ) : failure ? null : (
        <EmptyListing
          icon={SearchX}
          title="No matching files"
          description="Try other words."
          action={
            <Button variant="tertiary" render={<Link to="/" />}>
              Open {DriveRoot.label}
            </Button>
          }
        />
      )}
      {/* Said even when the rebuilt list is empty. */}
      {search.restarted && (
        <p role="status" className="text-pretty text-sm text-muted-foreground">
          The results changed while you were looking through them, so the list
          was rebuilt from the top.
        </p>
      )}
      {/* Results already shown stay; the problem is said below them, calmly when a moment fixes it. */}
      {failure && (
        <div className="flex flex-wrap items-center gap-3">
          <p
            role={failure.kind === "failed" ? "alert" : "status"}
            className={cn(
              "text-pretty text-sm",
              failure.kind === "failed"
                ? "text-destructive"
                : "text-muted-foreground",
            )}
          >
            {failure.message}
          </p>
          <Button variant="tertiary" size="compact" onClick={retry}>
            Search again
          </Button>
        </div>
      )}
      {(gathering || tooMany) && search.entries.length > 0 && (
        <p role="status" className="text-pretty text-sm text-muted-foreground">
          {tooMany ? (
            `Sorting by ${order.label.toLowerCase()} needs every match, and there are more than ${count.format(sortCap)}: the most relevant show first. Narrow the search to sort them.`
          ) : (
            <>
              <Spinner className="mr-1.5 inline-block align-[-3px]" />
              Loading every match to sort them by {order.label.toLowerCase()}
            </>
          )}
        </p>
      )}
      {!search.complete && (
        <p role="status" className="text-pretty text-sm text-muted-foreground">
          Nimbus is still indexing your drive after starting. Some matches may
          be missing; search again in a minute.
        </p>
      )}
      {search.complete && content.settled && !content.complete && (
        <p role="status" className="text-pretty text-sm text-muted-foreground">
          Nimbus is still reading your files. Some matches inside files may be
          missing.
        </p>
      )}
      {matches && shown > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <p
            role="status"
            className="text-pretty text-sm text-muted-foreground"
          >
            {more
              ? `Showing ${count.format(shown)} of ${count.format(matches.count)}${matches.exact ? "" : " or more"} matches.`
              : `${count.format(shown)} ${shown === 1 ? "match" : "matches"}.`}
          </p>
          {more && (
            <Button
              variant="tertiary"
              size="compact"
              className="aria-disabled:not-aria-busy:opacity-50"
              loading={loadingAny}
              aria-busy={loadingAny || undefined}
              // Keyboard focus stays on the button while the next page loads, which Base UI's
              // button keeps where this one renders it.
              render={
                <ButtonPrimitive
                  focusableWhenDisabled
                  disabled={!showMore.ready}
                  onClick={showMore.load}
                />
              }
            >
              {`Show ${count.format(showMore.count)} more`}
            </Button>
          )}
        </div>
      )}
    </div>
  );
  return (
    <PaneLinks.Provider value={links}>
      <FolderCard
        pane={null}
        attachToolbar={attach}
        moves={moves}
        breadcrumbs={<h1 className={PageLayout.cardTitle}>{title}</h1>}
        // As a folder's: on a phone the sort and filter drawer offers the view.
        tools={<FiltersRow {...filters} inlineView="wide" />}
        body={body}
      />
    </PaneLinks.Provider>
  );
}
