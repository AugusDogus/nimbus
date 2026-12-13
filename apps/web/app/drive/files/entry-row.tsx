import { Check } from "lucide-react";
import { FileName } from "@/components/file-name";
import { FolderLink } from "./folder-link";
import {
  memo,
  useId,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
// Rows mount continuously while scrolling large folders. Their classes never conflict, so they
// are joined directly instead of through `cn`.
const classes = (...values: (string | false)[]) =>
  values.filter(Boolean).join(" ");
import { EntryActionsButton, openMenuAt } from "./entry-menu";
import { prefetchPreview } from "./preview-dialog";
import { EntryThumbnail } from "./entry-thumbnail";
import { EntryIcon } from "./file-icons";
import { FileEntry } from "./types";
import type { useFileActions } from "./use-file-actions";
import { EntryShape } from "./entry-shape";
import { entryGeometry } from "./entry-layout";

type DragProps = {
  draggable: boolean;
  onDragStart?: (event: DragEvent<HTMLElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLElement>) => void;
  onDragLeave?: (event: DragEvent<HTMLElement>) => void;
  onDrop?: (event: DragEvent<HTMLElement>) => void;
};

/**
 * Callbacks shared by every row. The view passes one stable object whose methods call its latest
 * handlers, so rows re-render only when their own data changes, not on every scroll frame.
 */
export type EntryRowHandlers = {
  click(event: MouseEvent<HTMLElement>, entry: FileEntry, index: number): void;
  pointerDown(event: PointerEvent<HTMLElement>, index: number): void;
  pointerMove(event: PointerEvent<HTMLElement>): void;
  pointerEnd(): void;
  nativeContextMenu(event: MouseEvent<HTMLElement>): void;
  /** Open the touch actions drawer for an entry. */
  openDrawer(entry: FileEntry): void;
  focus(entry: FileEntry): void;
  dragProps(entry: FileEntry): DragProps;
};

type Props = {
  entry: FileEntry;
  index: number;
  ariaRowIndex: number;
  view: "list" | "grid";
  selected: boolean;
  selectionActive: boolean;
  tabbable: boolean;
  dragging: boolean;
  /** Whether a drag over this folder would be taken, refused, or it is not under the pointer. */
  dropState: "allowed" | "refused" | null;
  /** A move is running: nothing can be dragged until it ends. */
  dragLocked: boolean;
  /** The primary pointer is a finger: the actions button opens the drawer instead of a menu. */
  touch: boolean;
  /** Items drag only with a mouse, trackpad or pen; touch moves them with the Move action. */
  canDrag: boolean;
  /** The whole selection when this entry is part of a multi-selection, otherwise null. */
  selectionTargets: readonly FileEntry[] | null;
  /** This row's actions menu is open. */
  menuOpen: boolean;
  /** Its item just arrived here: highlighted once as it shows (see `Arrivals`). */
  arrived: boolean;
  actions: ReturnType<typeof useFileActions>;
  handlers: EntryRowHandlers;
  top: number;
  height: number;
  /** Grid cards set their horizontal position; list rows span the width. */
  left?: string;
  width?: string;
  /** Replaces the plain name, e.g. to add search context. */
  renderName?: (entry: FileEntry, view: "list" | "grid") => ReactNode;
  /** In list view, what follows the name, such as its columns (see `EntryColumns`). */
  renderDetails?: (entry: FileEntry) => ReactNode;
};

export const EntryRow = memo(function EntryRow({
  entry,
  index,
  ariaRowIndex,
  view,
  selected,
  selectionActive,
  tabbable,
  dragging,
  dropState,
  dragLocked,
  touch,
  canDrag,
  selectionTargets,
  menuOpen,
  arrived,
  actions,
  handlers,
  top,
  height,
  left,
  width,
  renderName,
  renderDetails,
}: Props) {
  // The row's name is its item's name alone; a list's columns, such as its date and size,
  // describe it instead of joining its name.
  const nameId = useId();
  const detailsId = useId();
  // Handlers resolve at event time: the view's handlers do not exist during server rendering.
  const drag = !canDrag
    ? { draggable: false }
    : {
        draggable: !dragLocked && FileEntry.canMove(entry),
        onDragStart: (event: DragEvent<HTMLElement>) =>
          handlers.dragProps(entry).onDragStart?.(event),
        onDragEnd: () => handlers.dragProps(entry).onDragEnd?.(),
        onDragOver: (event: DragEvent<HTMLElement>) =>
          handlers.dragProps(entry).onDragOver?.(event),
        onDragLeave: (event: DragEvent<HTMLElement>) =>
          handlers.dragProps(entry).onDragLeave?.(event),
        onDrop: (event: DragEvent<HTMLElement>) =>
          handlers.dragProps(entry).onDrop?.(event),
      };
  const check = (
    <span
      data-entry-check
      aria-hidden
      className={classes(
        "flex size-5 shrink-0 items-center justify-center rounded-full border transition-opacity duration-150",
        selected
          ? "border-primary bg-primary text-primary-foreground"
          : "border-muted-foreground/60 bg-background",
        // A finger long-presses to select, so its circles wait for a selection; a mouse at any
        // width finds them on hover, as it does the actions button.
        selected || selectionActive
          ? "opacity-100"
          : "opacity-0 pointer-fine:group-hover/entry:opacity-100",
      )}
    >
      {selected && <Check className="size-3.5" strokeWidth={3} />}
    </span>
  );
  const content = (
    <>
      {view === "list" ? (
        <span className={EntryShape.listIcon}>
          <EntryIcon
            type={entry.type}
            name={entry.name}
            className={classes(
              "size-5 text-muted-foreground transition-opacity duration-150",
              selected || selectionActive
                ? "opacity-0"
                : "pointer-fine:group-hover/entry:opacity-0",
            )}
          />
          <span className="absolute inset-0">{check}</span>
        </span>
      ) : (
        <>
          <span className="absolute left-2 top-2 z-10">{check}</span>
          {/* The picture takes the card's height less the name's, which the grid row fixes, so
              loading or failing never moves anything. A thumbnail fills it; an icon sits in it. */}
          <EntryThumbnail
            entry={entry}
            fill
            fallback={
              <EntryIcon
                type={entry.type}
                name={entry.name}
                className="size-10 shrink-0 text-muted-foreground"
              />
            }
            className={EntryShape.cardPicture}
          />
        </>
      )}
      {view === "grid" ? (
        // Longer names truncate after two lines, and names without spaces break anywhere.
        <span className={EntryShape.cardName}>
          <span
            id={nameId}
            className="line-clamp-2 min-w-0 text-center text-sm leading-5 [overflow-wrap:anywhere]"
          >
            {renderName ? renderName(entry, view) : entry.name}
          </span>
        </span>
      ) : (
        <>
          <span
            id={nameId}
            className={classes(
              EntryShape.listName,
              renderDetails !== undefined && "md:flex-1",
            )}
          >
            {renderName ? (
              renderName(entry, view)
            ) : (
              <FileName name={entry.name} />
            )}
          </span>
          {renderDetails && (
            <span id={detailsId} className="contents">
              {renderDetails(entry)}
            </span>
          )}
        </>
      )}
    </>
  );
  const common = {
    ...drag,
    "aria-busy": dragLocked && dragging,
    "data-drop-target":
      dropState === "allowed"
        ? true
        : dropState === "refused"
          ? "refused"
          : undefined,
    className: classes(
      EntryShape.entry,
      view === "grid"
        ? EntryShape.card
        : height > entryGeometry.list.height
          ? EntryShape.tallListRow
          : EntryShape.listRow,
      "data-arrived:animate-[entry-arrived_1.6s_cubic-bezier(0.23,1,0.32,1)]",
      // Background states are exclusive, so no class merging is needed.
      selected || dropState === "allowed"
        ? "bg-accent"
        : view === "grid"
          ? "bg-muted/30 hover:bg-accent/70"
          : "hover:bg-accent/70",
      dragging && "opacity-50",
      // Outlined as keyboard focus outlines it while its actions are open, to show what they are
      // for. Selection is the background and the check, so this never reads as selected.
      menuOpen && "outline-2 outline-ring",
      dropState === "allowed" && "ring-2 ring-inset ring-primary",
      dropState === "refused" &&
        "cursor-not-allowed ring-2 ring-inset ring-destructive/50",
    ),
    tabIndex: tabbable ? 0 : -1,
    "aria-labelledby": nameId,
    "aria-describedby":
      view === "list" && renderDetails ? detailsId : undefined,
    "data-entry-name": entry.name,
    "data-entry-path": entry.path,
    "data-menu-open": menuOpen || undefined,
    // Just moved, copied, uploaded or made here: highlighted once as it shows, where it landed.
    "data-arrived": arrived || undefined,
    onClick: (event: MouseEvent<HTMLElement>) =>
      handlers.click(event, entry, index),
    onPointerDown: (event: PointerEvent<HTMLElement>) =>
      handlers.pointerDown(event, index),
    onPointerMove: handlers.pointerMove,
    onPointerUp: handlers.pointerEnd,
    onPointerCancel: handlers.pointerEnd,
    onContextMenu: handlers.nativeContextMenu,
  };
  return (
    <div
      role="row"
      aria-rowindex={ariaRowIndex}
      aria-selected={selected}
      data-entry-row
      data-row-path={entry.path}
      className="group/entry"
      style={{
        position: "absolute",
        top,
        height,
        left: left ?? 0,
        ...(width ? { width } : { right: 0 }),
      }}
    >
      <div role="gridcell" className="relative h-full">
        {entry.type === "dir" ? (
          <FolderLink
            {...common}
            path={entry.path}
            // Rows scroll past by the hundred; listings are prefetched on hover and focus below.
            preload={false}
            onMouseEnter={() => actions.prefetchFolder(entry)}
            onFocus={() => {
              handlers.focus(entry);
              actions.prefetchFolder(entry);
            }}
          >
            {content}
          </FolderLink>
        ) : (
          <button
            {...common}
            type="button"
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch" && !event.buttons)
                prefetchPreview(entry.path, event.currentTarget);
            }}
            onFocus={(event) => {
              handlers.focus(entry);
              prefetchPreview(entry.path, event.currentTarget);
            }}
          >
            {content}
          </button>
        )}
        <EntryActionsButton
          name={entry.name}
          count={selectionTargets?.length ?? 1}
          tabbable={tabbable}
          open={menuOpen}
          onOpen={(event) => {
            if (touch) handlers.openDrawer(entry);
            else openMenuAt(event);
          }}
        />
      </div>
    </div>
  );
});
