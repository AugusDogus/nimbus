/**
 * The classes that give a listing's rows, cards and section titles their shape. The listing and
 * its skeletons share them, with `entryGeometry` for the sizes the layout computes, so a skeleton
 * keeps step with the entries that replace it.
 */
export const EntryShape = {
  /** A section's title, such as "Folders", in its row of `entryGeometry.header.height`. */
  title: "px-3 text-balance text-xs font-medium text-muted-foreground",
  /**
   * The row of column titles above a list, from 768 px (see `EntryColumns`); its rows line up
   * under it, sharing its left and right padding.
   */
  columns:
    // reach: below 768 px the Sort menu orders by the same fields
    "mb-1 hidden h-9 items-center gap-3 border-b border-border/60 pl-3 pr-12 text-xs font-medium text-muted-foreground md:flex",
  /** A person's initial before a section's title, as the account menu shows one. */
  titleMark:
    "flex size-4 shrink-0 items-center justify-center rounded-full bg-secondary text-[9px] font-semibold text-secondary-foreground",
  /** What every entry's link or button shares, in list and grid view. */
  entry:
    "w-full rounded-lg text-left [-webkit-touch-callout:none] focus-visible:outline-2 focus-visible:outline-ring",
  listRow: "flex h-12 items-center gap-3 py-3 pl-3 pr-12",
  /** A list row taller than a name, its icon and columns on the name's line at the top. */
  tallListRow: "flex h-full items-start gap-3 py-2.5 pl-3 pr-12",
  listIcon: "relative flex size-5 shrink-0 items-center justify-center",
  listName: "min-w-0 truncate text-sm",
  card: "relative flex h-full flex-col overflow-hidden border",
  cardPicture: "min-h-0 w-full flex-1 bg-muted/40",
  /**
   * The name's area always holds two lines, a one-line name centred in it, so every card's
   * picture keeps the same height whatever its name.
   */
  cardName: "mx-3 my-2 flex h-10 shrink-0 items-center justify-center",
  /** The entry's actions button, at its top right; it shows on hover only with a fine pointer. */
  actions:
    "absolute right-2 top-2 shrink-0 pointer-coarse:right-0.5 pointer-coarse:top-0.5 pointer-coarse:size-11",
} as const;
