import { Button, type ButtonProps } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { FiltersRowProps } from "../files/filters-row";
import { TrashOrder } from "./trash-order";

/**
 * Trash's parts, which the page and its skeletons share, so a skeleton keeps step with the items
 * that replace it.
 */
export const TrashShape = {
  /** The card header's tools: the sort control, then Empty trash. */
  tools: "flex shrink-0 items-center gap-2",
  list: "divide-y rounded-lg border",
  item: "flex flex-wrap items-center gap-3 p-4",
  /** The item's icon and text, which stay side by side when its actions wrap under them. */
  itemMain: "flex min-w-0 flex-1 basis-60 items-center gap-3",
  /** The icon's box, as a list row's (see `EntryShape.listIcon`). */
  icon: "flex size-5 shrink-0 items-center justify-center",
  /** A container, so the dates choose their lines by its width (see `TrashDates`). */
  itemText: "@container/trash min-w-0 flex-1",
  /** Restore and Delete permanently, which wrap together: beside the text, or under it. */
  actions: "flex shrink-0 items-center gap-3",
  /** The item's name, then where it was in the space the name leaves. */
  path: "flex min-w-0 items-baseline text-sm font-medium",
  place:
    "ml-2 min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground",
  emptyLabel: "Empty trash",
} as const;

/**
 * Trash's sort control, choosing with `choose`: a folder's, with Trash's own orders, and no view
 * or grouping (see `TrashOrder`).
 */
export function trashFilters(
  sort: string | undefined,
  choose: (sort: string | undefined) => void,
): FiltersRowProps {
  return {
    sort: {
      choices: TrashOrder.all,
      value: TrashOrder.pick(sort).value,
      onChange: (value) => choose(TrashOrder.param(TrashOrder.pick(value))),
    },
    view: null,
    group: null,
  };
}

/** What Trash keeps, above its items, the same before and after they load. */
export function TrashIntro() {
  return (
    <p className="text-pretty text-sm text-muted-foreground">
      Items are kept for 30 days. Restoring an item brings back its direct
      permissions, not its public links: moving an item to trash removes it from
      every link for good.
    </p>
  );
}

const bar = "motion-reduce:animate-none";

/**
 * When an item was deleted and when it expires: one line where the item's text is wide enough
 * for any two dates, else a line each, so an item's height never turns on its dates' digits.
 * With `placeholder`, each date is drawn as a bar of that class, for the skeleton.
 */
export function TrashDates({
  deleted,
  expires,
  placeholder,
}: {
  deleted: string;
  expires: string;
  placeholder?: string;
}) {
  return (
    <p className="mt-1 flex flex-col text-xs tabular-nums text-muted-foreground @[20rem]/trash:flex-row @[20rem]/trash:gap-1">
      <span className="truncate">
        <span className={placeholder}>Deleted {deleted}</span>
      </span>
      <span aria-hidden className="hidden @[20rem]/trash:inline">
        ·
      </span>
      <span className="truncate">
        <span className={placeholder}>Expires {expires}</span>
      </span>
    </p>
  );
}

/**
 * A button still to come: the button itself, so it takes the size its `label` gives it, drawn
 * as a placeholder (its fill, on the button's inner layer, greyed and its label hidden).
 */
export function PendingButton({
  label,
  variant,
}: {
  label: string;
  variant: ButtonProps["variant"];
}) {
  return (
    <Button
      aria-hidden
      tabIndex={-1}
      variant={variant}
      size="compact"
      className={cn(
        "pointer-events-none animate-pulse text-transparent [&>span:first-child]:bg-accent [&>span:first-child]:shadow-none",
        bar,
      )}
    >
      {label}
    </Button>
  );
}

/** Trash's items before they arrive: the shape of a few, buttons included. */
export function TrashSkeleton() {
  return (
    <ul aria-hidden className={TrashShape.list}>
      {Array.from({ length: 3 }, (_, index) => (
        <li key={index} data-trash-placeholder className={TrashShape.item}>
          <div className={TrashShape.itemMain}>
            <span className={TrashShape.icon}>
              <Skeleton className={cn("size-5 rounded", bar)} />
            </span>
            <div className={TrashShape.itemText}>
              <div className="flex h-5 items-center">
                <Skeleton className={cn("h-3.5 w-48 max-w-full", bar)} />
              </div>
              <TrashDates
                deleted="00/00/0000"
                expires="00/00/0000"
                placeholder={cn(
                  "animate-pulse rounded bg-accent text-transparent",
                  bar,
                )}
              />
            </div>
          </div>
          <div className={TrashShape.actions}>
            <PendingButton label="Restore" variant="tertiary" />
            <PendingButton label="Delete permanently" variant="ghost" />
          </div>
        </li>
      ))}
    </ul>
  );
}
