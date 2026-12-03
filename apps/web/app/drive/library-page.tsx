import { Link } from "@/components/link";
import { useQuery } from "@tanstack/react-query";
import { Clock, Star, Users } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { trpc, trpcClient } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { PageLayout } from "@/components/page-layout";
import { EntrySkeleton } from "./files/loading-skeleton";
import { TransferDialog } from "./files/entry-dialogs";
import { EntriesView } from "./files/entries-view";
import { EmptyListing } from "./files/empty-listing";
import { FiltersRow } from "./files/filters-row";
import { FolderCard, useBackOnly, useToolbarSlot } from "./files/folder-card";
import {
  useClashChoices,
  useClashHandoff,
  useEntryDialog,
} from "./files/use-entry-dialog";
import { useFileActions } from "./files/use-file-actions";
import { useFileDrag } from "./files/use-file-drag";
import { DriveRoot } from "@nimbus/api/drive-root";
import { ListOrder } from "./files/list-order";
import type { FileEntry } from "./files/types";
import type { EntrySection } from "./files/entry-layout";
import { ListGrouping } from "./files/list-grouping";
import { ListSections } from "./files/list-sections";
import { EntryColumns } from "./files/entry-columns";
import { pageTitles, useListFilters } from "./list-filters";

/** What a list page puts on a card: the tools after its title, its header row, its listing. */
export type ListCardParts = {
  tools: ReactNode;
  attachToolbar: (element: HTMLDivElement | null) => void;
  body: ReactNode;
};

const emptyText = {
  starred: {
    icon: Star,
    title: "No starred items",
    description: "Star a file or folder from its actions menu to find it here.",
  },
  shared: {
    icon: Users,
    title: "Nothing shared with you",
    description: "Files shared with your account or groups will appear here.",
  },
  recent: {
    icon: Clock,
    title: "Nothing opened yet",
    description: "Files you preview and folders you visit will appear here.",
  },
} as const;

export function LibraryPage({
  kind,
  sort,
  frame,
}: {
  kind: "starred" | "recent" | "shared";
  /** The address's order, absent for the page's default (see `useListFilters`). */
  sort: string | undefined;
  /** The card around the listing where the page has its own, as Shared's, around its tabs. */
  frame?: (parts: ListCardParts) => ReactNode;
}) {
  const { order, prefs, filters } = useListFilters(kind, sort);
  const view = prefs.view;
  const grouped = ListGrouping.resolve(prefs, kind) === "group";
  const top = useQuery(trpc.access.me.queryOptions()).data?.top ?? "";
  // Recent's days are counted from when the page opened.
  const [now] = useState(() => Date.now());
  const bookmarks = useQuery({
    queryKey: ["catalog", "bookmarks"],
    queryFn: () => trpcClient.catalog.bookmarks.query(),
    enabled: kind === "starred" || kind === "recent",
  });
  const shared = useQuery({
    queryKey: ["catalog", "shared"],
    queryFn: () => trpcClient.catalog.shared.query(),
    enabled: kind === "shared",
  });
  const active = kind === "shared" ? shared : bookmarks;
  // In the page's order, then in groups where the list is grouped, each keeping that order.
  const sections = useMemo((): EntrySection<FileEntry>[] => {
    if (kind === "shared") {
      const entries = ListOrder.apply(shared.data ?? [], order);
      return grouped ? ListSections.byOwner(entries) : [{ title: "", entries }];
    }
    const entries = ListOrder.apply(
      (bookmarks.data ?? []).filter(
        (entry) => kind !== "starred" || entry.starred,
      ),
      order,
    );
    if (!grouped) return [{ title: "", entries }];
    return kind === "recent"
      ? ListSections.byDay(entries, now)
      : ListSections.byFolder(entries, top);
  }, [kind, shared.data, bookmarks.data, order, grouped, top, now]);
  const empty = sections.every((section) => section.entries.length === 0);
  // A list view shows each item's columns on a computer: its folder, when, and size, grouped or
  // not. A phone's row names the folder of a name that repeats in the list, and when only
  // without groups, which say when or where.
  const columns = useMemo((): EntryColumns => {
    const opened = new Map(
      (bookmarks.data ?? []).map((entry) => [entry.path, entry.accessedAt]),
    );
    return {
      location: { kind: "folder" },
      when:
        kind === "recent"
          ? { kind: "opened", at: (entry) => opened.get(entry.path) ?? null }
          : { kind: "modified" },
      phone: grouped ? "folder" : "when-and-folder",
    };
  }, [kind, bookmarks.data, grouped]);
  const details = useMemo(
    () =>
      EntryColumns.details(columns, {
        top,
        repeated: EntryColumns.repeatedNames(
          sections.flatMap((section) => section.entries),
        ),
        now,
      }),
    [columns, top, sections, now],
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
  } = useEntryDialog(kind, actions.recordVisit);
  useClashChoices(clashHandoff, offer);
  const moves = useBackOnly();
  const { toolbarRef, selectionSlot, attach } = useToolbarSlot();
  const label = kind === "shared" ? "Shared with me" : pageTitles[kind];
  const body = (
    <div className="space-y-6">
      {/* A failed refresh keeps the list it already has, and the selection in it. */}
      {active.isError && active.data !== undefined && (
        <div className="flex flex-wrap items-center gap-3">
          <p
            role="status"
            className="text-pretty text-sm text-muted-foreground"
          >
            Could not refresh this list. Showing what was loaded before.
          </p>
          <Button
            variant="tertiary"
            size="compact"
            onClick={() => void active.refetch()}
          >
            Try again
          </Button>
        </div>
      )}
      <TransferDialog
        dialog={dialog}
        actions={actions}
        onClose={() => onDialog(null)}
      />
      {active.isError && active.data === undefined ? (
        <p role="alert" className="text-pretty text-destructive">
          {active.error.message}
        </p>
      ) : active.isPending ? (
        <EntrySkeleton view={view} head={grouped ? "title" : "columns"} />
      ) : !empty ? (
        <EntriesView
          view={view}
          sections={sections}
          listColumns={{
            header: (
              <EntryColumns.Header columns={columns} sort={filters.sort} />
            ),
            details,
          }}
          actions={actions}
          drag={drag}
          restoreKey={`${kind}:${view}`}
          label={label}
          toolbarRef={toolbarRef}
          selectionSlot={selectionSlot}
          dialog={dialog}
          onDialog={onDialog}
        />
      ) : (
        <EmptyListing
          {...emptyText[kind]}
          action={
            <Button variant="tertiary" render={<Link to="/" />}>
              Open {DriveRoot.label}
            </Button>
          }
        />
      )}
    </div>
  );
  // As a folder's: on a phone the sort and filter drawer offers the view.
  const tools = <FiltersRow {...filters} inlineView="wide" />;
  return frame ? (
    frame({ tools, attachToolbar: attach, body })
  ) : (
    <FolderCard
      pane={null}
      attachToolbar={attach}
      moves={moves}
      breadcrumbs={<h1 className={PageLayout.cardTitle}>{label}</h1>}
      tools={tools}
      body={body}
    />
  );
}
