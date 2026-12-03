import { DriveRoot } from "@nimbus/api/drive-root";
import { BreadcrumbTrail } from "./breadcrumb-trail";
import type { EntrySection } from "./entry-layout";
import type { FileEntry } from "./types";
import { When } from "./when";

/**
 * How each list groups its items, already in the list's order: each group keeps that order, so a
 * list sorted by name lists each day's or owner's items by name.
 */

/**
 * A folder's items by type: its folders, then its files. A folder of one type only is one group,
 * untitled: a lone title would say nothing.
 */
function byType<T extends Pick<FileEntry, "type">>(
  entries: readonly T[],
): EntrySection<T>[] {
  const folders = entries.filter((e) => e.type === "dir");
  const files = entries.filter((e) => e.type !== "dir");
  if (folders.length === 0 || files.length === 0)
    return [{ title: "", entries }];
  return [
    { title: "Folders", entries: folders },
    { title: "Files", entries: files },
  ];
}

const days = [
  "Today",
  "Yesterday",
  "Earlier this week",
  "Earlier this month",
  "Older",
] as const;

/** Which of `days` an item opened at `at` falls in, seen at `now`, by the local calendar. */
function dayOf(at: number, now: number): (typeof days)[number] {
  const ago = When.daysAgo(at, now);
  if (ago <= 0) return "Today";
  if (ago === 1) return "Yesterday";
  if (ago < 7) return "Earlier this week";
  const opened = new Date(at);
  const today = new Date(now);
  return opened.getFullYear() === today.getFullYear() &&
    opened.getMonth() === today.getMonth()
    ? "Earlier this month"
    : "Older";
}

/** Recent's items by the day each was last opened, today first. */
function byDay<T extends { accessedAt: number }>(
  entries: readonly T[],
  now: number,
): EntrySection<T>[] {
  return days.map((title) => ({
    title,
    entries: entries.filter((entry) => dayOf(entry.accessedAt, now) === title),
  }));
}

/** Groups titled by `key`, by name, the group named `last` after the others. */
function keyed<T>(
  entries: readonly T[],
  key: (entry: T) => string,
  last: string,
): { title: string; entries: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const title = key(entry);
    const group = groups.get(title);
    if (group) group.push(entry);
    else groups.set(title, [entry]);
  }
  return [...groups]
    .sort(
      ([a], [b]) =>
        Number(a === last) - Number(b === last) || a.localeCompare(b),
    )
    .map(([title, grouped]) => ({ title, entries: grouped }));
}

/**
 * Shared's items by owner, each group marked as a person's; items outside every home folder
 * belong to the drive itself, and come last under its name.
 */
function byOwner<T extends { owner: string | null }>(
  entries: readonly T[],
): EntrySection<T>[] {
  const owned = entries.flatMap((entry) =>
    entry.owner === null ? [] : [{ entry, owner: entry.owner }],
  );
  return [
    ...keyed(owned, (item) => item.owner, "").map(
      (section): EntrySection<T> => ({
        title: section.title,
        entries: section.entries.map((item) => item.entry),
        mark: "person",
      }),
    ),
    {
      title: DriveRoot.label,
      entries: entries.filter((entry) => entry.owner === null),
    },
  ];
}

/** Starred's group for items the account reaches only through sharing, outside its top folder. */
const sharedWithYou = "Shared with you";

/**
 * Starred's items by the folder they are under, below the account's `top` as the breadcrumb
 * names it: an item in Files/Projects/2026 is under Projects, and one directly in Files under
 * Files. Items outside the top folder, shared with the account, come last.
 */
function byFolder<T extends Pick<FileEntry, "path">>(
  entries: readonly T[],
  top: string,
): EntrySection<T>[] {
  return keyed(
    entries,
    (entry) => {
      const slash = entry.path.lastIndexOf("/");
      const folder = slash < 0 ? "" : entry.path.slice(0, slash);
      const trail = BreadcrumbTrail.of(folder, top, DriveRoot.label);
      if (trail.root.path !== top) return sharedWithYou;
      return trail.crumbs[0]?.label ?? trail.root.label;
    },
    sharedWithYou,
  );
}

export const ListSections = {
  byType,
  byDay,
  byOwner,
  byFolder,
  sharedWithYou,
} as const;
