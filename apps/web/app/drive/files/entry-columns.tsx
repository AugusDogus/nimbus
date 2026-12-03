import { ArrowDown, ArrowUp, Folder } from "lucide-react";
import type { ReactNode } from "react";
import { ByteSize } from "@/lib/byte-size";
import { BreadcrumbTrail } from "./breadcrumb-trail";
import { EntryShape } from "./entry-shape";
import type { SortChoice } from "./sort-choice";
import type { FileEntry } from "./types";
import { When } from "./when";

/**
 * What a list shows beside each name. On a computer: sortable columns, grouped or not, with the
 * folder each item is in where the list gathers items from many (Recent, Starred, Shared, search
 * results). On a phone: one line, when at the right, and an item's folder only where another
 * item in the list has the same name.
 */
export type EntryColumns = {
  /**
   * The Location column: the folder each item is in, named as the breadcrumb names it, or drawn
   * by the page (a search marks its matches in it); none for a folder's own listing.
   */
  location:
    | { kind: "folder" }
    | { kind: "drawn"; cell: (entry: FileEntry) => ReactNode }
    | null;
  /** The one time a row shows: when the account last opened it, on Recent, else when it changed. */
  when:
    | { kind: "opened"; at: (entry: FileEntry) => number | null }
    | { kind: "modified" };
  /**
   * What a phone's row shows after the name: when, at the right, and the folder of a name another
   * item in the list has (`when-and-folder`); that folder alone in a grouped list, whose titles
   * say when or where (`folder`); or nothing, where a search shows its own (`none`).
   */
  phone: "when-and-folder" | "folder" | "none";
};

/** The orders a column's header gives, first press first; another press gives the second. */
const orders = {
  name: ["name-asc", "name-desc"],
  location: ["location-asc", "location-desc"],
  opened: ["recent", "recent-oldest"],
  modified: ["modified-desc", "modified-asc"],
  size: ["size-desc", "size-asc"],
} as const;

type ColumnKey = keyof typeof orders;

/** The widths the header and the rows share, so each cell sits under its title. */
const widths: Record<Exclude<ColumnKey, "name">, string> = {
  location: "w-[26%] max-w-56",
  opened: "w-28",
  modified: "w-28",
  size: "w-20 text-right",
};

const titles: Record<ColumnKey, string> = {
  name: "Name",
  location: "Location",
  opened: "Opened",
  modified: "Modified",
  size: "Size",
};

/** The columns after the name, in order. */
const keys = (columns: EntryColumns): Exclude<ColumnKey, "name">[] => [
  ...(columns.location ? (["location"] as const) : []),
  columns.when.kind,
  "size",
];

const folderOf = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf("/")));

/**
 * The columns' titles on a computer, each pressing to sort by it, and again to turn the order
 * round. A column whose orders the list does not offer is a plain title.
 */
function Header({
  columns,
  sort,
}: {
  columns: EntryColumns;
  sort: {
    choices: readonly SortChoice[];
    value: string;
    onChange: (value: string) => void;
  };
}) {
  const title = (key: ColumnKey) => {
    const [first, second] = orders[key];
    const offered = sort.choices.some((choice) => choice.value === first);
    if (!offered) return <span>{titles[key]}</span>;
    const active =
      sort.value === first ? "first" : sort.value === second ? "second" : null;
    const ascending =
      active !== null && (active === "first") === first.endsWith("-asc");
    const Arrow = ascending ? ArrowUp : ArrowDown;
    return (
      <button
        type="button"
        onClick={() => sort.onChange(active === "first" ? second : first)}
        className={
          "-mx-1.5 inline-flex h-7 max-w-full items-center gap-1 rounded-md px-1.5 hover:bg-accent/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" +
          (active ? " text-foreground" : "")
        }
      >
        <span className="truncate">{titles[key]}</span>
        {active && (
          <>
            <Arrow aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">
              {ascending ? ", sorted ascending" : ", sorted descending"}
            </span>
          </>
        )}
      </button>
    );
  };
  return (
    <div data-shape="columns" className={EntryShape.columns}>
      <span className="min-w-0 flex-1 pl-8">{title("name")}</span>
      {keys(columns).map((key) => (
        <span
          key={key}
          className={`flex shrink-0 ${widths[key]} ${key === "size" ? "justify-end" : ""}`}
        >
          {title(key)}
        </span>
      ))}
    </div>
  );
}

/** What follows a row's name: its cells on a computer, and on a phone its line's rest. */
function details(
  columns: EntryColumns,
  context: {
    /** The account's top folder, which locations name Files. */
    top: string;
    /** Names more than one item in the list has (see `repeatedNames`). */
    repeated: ReadonlySet<string>;
    now: number;
  },
) {
  const when = (entry: FileEntry) =>
    columns.when.kind === "opened" ? columns.when.at(entry) : entry.mtime;
  const cellClass =
    // reach: below 768 px the Sort menu orders by the same fields
    "hidden shrink-0 truncate text-[13px] tabular-nums text-muted-foreground md:block";
  return (entry: FileEntry): ReactNode => {
    const at = when(entry);
    const folder = folderOf(entry.path);
    const where = BreadcrumbTrail.spell(folder, context.top);
    return (
      <>
        {columns.phone !== "none" && context.repeated.has(entry.name) && (
          <span
            title={where}
            className="flex min-w-[3em] shrink items-center gap-1 overflow-hidden text-[13px] text-muted-foreground md:hidden"
          >
            <Folder aria-hidden className="size-3 shrink-0" />
            <span className="truncate">
              {BreadcrumbTrail.name(folder, context.top)}
            </span>
          </span>
        )}
        {columns.phone === "when-and-folder" && at !== null && (
          <span className="ml-auto shrink-0 pl-3 text-[13px] tabular-nums text-muted-foreground md:hidden">
            {When.short(at, context.now)}
          </span>
        )}
        {keys(columns).map((key) =>
          key === "location" ? (
            <span
              key={key}
              title={where}
              className={`${cellClass} ${widths[key]}`}
            >
              {columns.location?.kind === "drawn"
                ? columns.location.cell(entry)
                : BreadcrumbTrail.name(folder, context.top)}
            </span>
          ) : key === "size" ? (
            <span key={key} className={`${cellClass} ${widths[key]}`}>
              {entry.type === "dir" || entry.size === null
                ? ""
                : ByteSize.format(entry.size)}
            </span>
          ) : (
            <span
              key={key}
              title={at === null ? undefined : When.full(at)}
              className={`${cellClass} ${widths[key]}`}
            >
              {at === null ? "" : When.short(at, context.now)}
            </span>
          ),
        )}
      </>
    );
  };
}

/** The names more than one of `entries` has. */
function repeatedNames(entries: readonly Pick<FileEntry, "name">[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { name } of entries) {
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  return repeated;
}

export const EntryColumns = { Header, details, repeatedNames } as const;
