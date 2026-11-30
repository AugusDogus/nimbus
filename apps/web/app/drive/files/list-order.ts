import { Clock, FolderTree, Sparkles } from "lucide-react";
import type { UserPreferences } from "@nimbus/api/context";
import { sortEntries } from "./entry-sort";
import type { SortChoice } from "./sort-choice";
import { SortOption } from "./sort-option";
import type { FileEntry } from "./types";

/** The listings besides folders: items gathered from many folders. */
export type ListPage = "recent" | "search" | "starred" | "shared";

/**
 * One way to order such a listing: by a field, as a folder sorts; by the folder each item is in
 * (`location`); or as the server gives it (`kept`), which is what a page means by "most recent"
 * or "relevance", or the other way round (`reversed`), as least recent.
 */
export type ListOrder = SortChoice & {
  by:
    | { kind: "kept"; reversed: boolean }
    | {
        kind: "field";
        field: UserPreferences["sortField"];
        direction: UserPreferences["sortDirection"];
      }
    | { kind: "location"; direction: UserPreferences["sortDirection"] };
};

const fields: readonly ListOrder[] = SortOption.all.map((option) => ({
  value: SortOption.value(option),
  label: option.label,
  icon: option.icon,
  key: option.key,
  order: option.order,
  direction: option.direction,
  by: { kind: "field", field: option.field, direction: option.direction },
}));

/** By each item's folder, then its name within the folder. */
const locations: readonly ListOrder[] = [
  {
    value: "location-asc",
    label: "Location (A to Z)",
    icon: FolderTree,
    key: "Location",
    order: "A to Z",
    direction: "asc",
    by: { kind: "location", direction: "asc" },
  },
  {
    value: "location-desc",
    label: "Location (Z to A)",
    icon: FolderTree,
    key: "Location",
    order: "Z to A",
    direction: "desc",
    by: { kind: "location", direction: "desc" },
  },
];

const mostRecent: ListOrder = {
  value: "recent",
  label: "Most recent",
  icon: Clock,
  key: "Opened",
  order: "Most recent",
  direction: "desc",
  by: { kind: "kept", reversed: false },
};
const leastRecent: ListOrder = {
  value: "recent-oldest",
  label: "Least recent",
  icon: Clock,
  key: "Opened",
  order: "Least recent",
  direction: "asc",
  by: { kind: "kept", reversed: true },
};
const relevance: ListOrder = {
  value: "relevance",
  label: "Relevance",
  icon: Sparkles,
  key: "Relevance",
  order: "Best match",
  direction: "desc",
  by: { kind: "kept", reversed: false },
};
const byName: ListOrder = {
  value: "name-asc",
  label: "Name (A to Z)",
  icon: SortOption.all[0]?.icon ?? Clock,
  key: "Name",
  order: "A to Z",
  direction: "asc",
  by: { kind: "field", field: "name", direction: "asc" },
};

/**
 * Each page's default: Recent most recent first (the order its server keeps, by when each item
 * was last opened or starred), search results by relevance, and Starred and Shared by name, as
 * folders start.
 */
const defaults: Record<ListPage, ListOrder> = {
  recent: mostRecent,
  search: relevance,
  starred: byName,
  shared: byName,
};

/**
 * Each page's orders, its default first. Search offers no type order: its results are found by
 * name, and type adds little there. Each page lists items from many folders, so each offers
 * their location too.
 */
const forPage: Record<ListPage, readonly ListOrder[]> = {
  recent: [mostRecent, leastRecent, ...fields, ...locations],
  search: [
    relevance,
    ...fields.filter(
      (order) => order.by.kind !== "field" || order.by.field !== "type",
    ),
    ...locations,
  ],
  starred: [...fields, ...locations],
  shared: [...fields, ...locations],
};

/** The order an address's `sort` names on `page`, or the page's default. */
const pick = (page: ListPage, value: string | undefined): ListOrder =>
  forPage[page].find((order) => order.value === value) ?? defaults[page];

/** The `sort` an address carries for `order`: none for the page's default, so links stay short. */
const param = (page: ListPage, order: ListOrder): string | undefined =>
  order.value === defaults[page].value ? undefined : order.value;

/** The folder an item at `path` is in: "" for the drive root. */
const folderOf = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf("/")));

/**
 * `entries` in `order`: as given for a kept order, or the other way round; by folder, then name;
 * otherwise sorted as a folder sorts.
 */
const apply = <T extends FileEntry>(
  entries: readonly T[],
  order: ListOrder,
): readonly T[] => {
  const by = order.by;
  if (by.kind === "kept") return by.reversed ? [...entries].reverse() : entries;
  const sorted = sortEntries(entries, {
    sortField: by.kind === "field" ? by.field : "name",
    sortDirection: by.direction,
    foldersFirst: false,
  });
  if (by.kind === "field") return sorted;
  // Stable: the items in each folder keep their order by name.
  const sign = by.direction === "desc" ? -1 : 1;
  return sorted.sort(
    (a, b) => sign * folderOf(a.path).localeCompare(folderOf(b.path)),
  );
};

export const ListOrder = { forPage, defaults, pick, param, apply } as const;
