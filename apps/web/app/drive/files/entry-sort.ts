import type { UserPreferences } from "@nimbus/api/context";
import { ListGrouping } from "./list-grouping";
import type { FileEntry } from "./types";

/** How a listing is sorted: by a field, with folders first when it is grouped by type. */
export type EntryOrder = Pick<
  UserPreferences,
  "sortField" | "sortDirection"
> & {
  foldersFirst: boolean;
};

/** A folder's order under the account's `prefs`: folders first while folders are grouped. */
export const folderOrder = (
  prefs: Pick<
    UserPreferences,
    "sortField" | "sortDirection" | "groupLists" | "listGrouping"
  >,
): EntryOrder => ({
  sortField: prefs.sortField,
  sortDirection: prefs.sortDirection,
  foldersFirst: ListGrouping.resolve(prefs, "files") === "group",
});

/** `entries` in the order a folder listing shows them under `order`. */
export function sortEntries<T extends FileEntry>(
  entries: readonly T[],
  order: EntryOrder,
): T[] {
  return [...entries].sort((a, b) => {
    // When grouping, always sort folders first
    if (order.foldersFirst && a.type !== b.type) {
      return a.type === "dir" ? -1 : 1;
    }

    let comparison = 0;
    switch (order.sortField) {
      case "name":
        comparison = a.name.localeCompare(b.name);
        break;
      case "type":
        comparison = a.type.localeCompare(b.type);
        break;
      case "modified":
        comparison = (a.mtime ?? 0) - (b.mtime ?? 0);
        break;
      case "size":
        comparison = (a.size ?? 0) - (b.size ?? 0);
        break;
      default:
        comparison = 0;
    }

    return order.sortDirection === "desc" ? -comparison : comparison;
  });
}
