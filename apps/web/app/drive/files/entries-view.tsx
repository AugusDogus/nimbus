import { MoveUp } from "./move-up";
import { lazyComponent } from "@/components/lazy-component";
import { useNavigate } from "@tanstack/react-router";
import { useReducedMotion } from "motion/react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { Device } from "@/lib/device";
import { EntryMenu, EntryMenuHost, type EntryMenuTarget } from "./entry-menu";
import { Arrivals } from "./arrivals";
import { EntryRow, type EntryRowHandlers } from "./entry-row";
import { EditEntryDialog, type EntryDialog } from "./entry-dialogs";
import { commandFor, typeaheadMatch } from "./entry-keys";
import { EntryLayout, entryGeometry, type EntrySection } from "./entry-layout";
import { PreviewDialog, preloadPreview } from "./preview-dialog";
import { Selection } from "./selection";
import { SelectionBar } from "./selection-bar";
import { FileEntry } from "./types";
import { usePaneHref } from "./pane-links";
import type { OtherPane, SplitControl } from "./split-layout";
import type { useFileActions } from "./use-file-actions";
import { DragHint } from "./drag-hint";
import { DropTarget } from "./drop-target";
import type { FileDrag } from "./use-file-drag";
import { useGridTrack } from "./use-grid-track";
import { useVirtualRows } from "./use-virtual-rows";
import { EntryShape } from "./entry-shape";

// Dialogs open on demand; keep them out of the page's first load.
const SharingDialog = lazyComponent(async () => ({
  default: (await import("./sharing-dialog")).SharingDialog,
}));
const VersionsDialog = lazyComponent(() => import("./versions-dialog"));
const ShareItemsDialog = lazyComponent(
  () => import("../shared/share-items-dialog"),
);
const ShortcutHelp = lazyComponent(async () => ({
  default: (await import("./shortcut-help")).ShortcutHelp,
}));

type Props = {
  view: "list" | "grid";
  sections: readonly EntrySection<FileEntry>[];
  actions: ReturnType<typeof useFileActions>;
  /** Dragging items onto folders, owned by the page so its other folder targets share it. */
  drag: FileDrag;
  /** The folder above the one shown when items may be moved up there; pages that are not a folder have none. */
  moveUp?: MoveUp;
  /** Identifies the folder and view whose scroll position is saved and restored. */
  restoreKey: string;
  /** Accessible name of the collection, such as the folder name. */
  label: string;
  /** Sticky toolbar covering the top of the scroll area. */
  toolbarRef?: RefObject<HTMLElement | null>;
  /** Element the selection bar overlays. Without one, the bar floats at the bottom of the screen. */
  selectionSlot?: HTMLElement | null;
  /** Replaces the plain name, e.g. to add search context. Keep it stable so rows stay memoized. */
  renderName?: (entry: FileEntry, view: "list" | "grid") => ReactNode;
  /**
   * In list view, columns after each name: their titles above the rows, and each row's cells
   * (`details`, kept stable as `renderName` is). A grouped list's titles head its groups too.
   */
  listColumns?: {
    header: ReactNode;
    details: (entry: FileEntry) => ReactNode;
  } | null;
  /** The open dialog, owned by the page (`useEntryDialog`) so page tools (WebMCP) can open dialogs too. */
  dialog: EntryDialog | null;
  onDialog: (dialog: EntryDialog | null) => void;
  /**
   * The entries are a folder being left while the next one loads. They stay on screen but take
   * no input, and their selection and menu are dropped, so nothing acts on items no longer shown.
   */
  stale?: boolean;
  /** Opening, closing and using a split view; folder pages offer it (see `SplitControl`). */
  split?: SplitControl;
  /** The other pane's folder in a split view, offered to the selection as a destination. */
  other?: OtherPane | null;
  /** A pane of a split view, narrower than the page: the selection bar keeps to icons. */
  compact?: boolean;
  /** Whether this listing shows where a drag would drop. A split view shows one for both panes. */
  dragHint?: boolean;
  /**
   * It replaces a placeholder that held a group title it does not have (see `EntrySkeleton`):
   * its rows start where the placeholder's were, and move up into the title's place.
   */
  closesTitle?: boolean;
};

const noSplit: SplitControl = { kind: "none" };

const longPressMs = 450;

export function EntriesView({
  view,
  sections,
  actions,
  drag,
  moveUp = MoveUp.none,
  restoreKey,
  label,
  toolbarRef,
  selectionSlot,
  renderName,
  listColumns = null,
  dialog,
  onDialog,
  stale = false,
  split = noSplit,
  other = null,
  compact = false,
  dragHint = true,
  closesTitle = false,
}: Props) {
  const navigate = useNavigate();
  const folderHref = usePaneHref();
  const keyboardHint = useId();
  // A finger opens item actions in the drawer, at every width.
  const coarse = Device.useCoarsePointer();
  const canDrag = Device.useAnyFinePointer();
  const containerRef = useRef<HTMLDivElement>(null);
  const gridTrack = useGridTrack(containerRef, view === "grid", compact);
  const { columns, height } =
    view === "grid" ? gridTrack : EntryLayout.listTrack;
  const layout = useMemo(
    () => EntryLayout.build(sections, view, { columns, height }),
    [sections, view, columns, height],
  );
  const order = useMemo(
    () => Selection.order(layout.entries.map((entry) => entry.path)),
    [layout.entries],
  );
  const names = useMemo(
    () => layout.entries.map((entry) => entry.name),
    [layout.entries],
  );

  const [selection, setSelection] = useState(Selection.empty);
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const [touchSelecting, setTouchSelecting] = useState(false);
  // Preview navigation follows the displayed order. Only computed while a preview is open.
  const previewing = dialog?.action === "preview";
  const previewable = useMemo(
    () =>
      previewing ? layout.entries.filter((entry) => entry.type === "file") : [],
    [previewing, layout.entries],
  );
  // A listing with files loads the preview's code once it has settled, so the first preview
  // opens at once.
  const hasFiles = layout.entries.some((entry) => entry.type === "file");
  useEffect(() => {
    if (!hasFiles) return;
    const timer = setTimeout(() => {
      if ("requestIdleCallback" in window)
        requestIdleCallback(preloadPreview, { timeout: 1000 });
      else preloadPreview();
    }, 500);
    return () => clearTimeout(timer);
  }, [hasFiles]);
  const [menu, setMenu] = useState<EntryMenu | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  // The shortcut help loads when first opened, and stays mounted so it can animate closed.
  const [helpWanted, setHelpWanted] = useState(false);
  if (helpOpen && !helpWanted) setHelpWanted(true);
  // Entries can leave the folder through live updates, moves, and other clients.
  const retained = useMemo(
    () => Selection.retain(selection, order),
    [selection, order],
  );
  if (retained !== selection) setSelection(retained);
  if (focusPath !== null && !order.index.has(focusPath)) setFocusPath(null);
  if (touchSelecting && selection.paths.size === 0) setTouchSelecting(false);
  if (stale && selection.paths.size > 0) setSelection(Selection.empty);
  if (stale && menu !== null) setMenu(null);
  const focusIndex =
    focusPath === null ? -1 : (order.index.get(focusPath) ?? -1);

  const fallbackToolbar = useRef<HTMLElement>(null);
  const virtual = useVirtualRows({
    layout,
    containerRef,
    obstructionRef: toolbarRef ?? fallbackToolbar,
    restoreKey,
    scrollerKey: compact,
  });
  const pendingFocus = useRef<string | null>(null);

  // What New just made scrolls into view where this listing first shows it, and is highlighted
  // as it comes. A frame later, once a grid has measured its columns and a page it opened on has
  // set its scroll.
  const arrivals = useSyncExternalStore(
    Arrivals.subscribe,
    Arrivals.version,
    Arrivals.version,
  );
  const currentLayout = useRef(layout);
  useLayoutEffect(() => {
    currentLayout.current = layout;
  }, [layout]);
  const { showRow, room } = virtual;
  const still = useReducedMotion() ?? false;
  // The item scrolled to, shown again while it is highlighted if a toast comes over it.
  const shownPath = useRef<string | null>(null);
  useEffect(() => {
    if (stale || Arrivals.toShow(layout.entries) < 0) return;
    const frame = requestAnimationFrame(() => {
      const shown = currentLayout.current;
      const index = Arrivals.toShow(shown.entries);
      if (index < 0) return;
      showRow(EntryLayout.rowOf(shown, index), still ? "instant" : "smooth");
      shownPath.current = shown.entries[index]?.path ?? null;
      Arrivals.shown();
    });
    return () => cancelAnimationFrame(frame);
  }, [arrivals, layout, stale, showRow, still]);
  // Room kept for a toast lets the item scroll clear of it (see `useVirtualRows`).
  useEffect(() => {
    const path = shownPath.current;
    if (stale || room === 0 || path === null || !Arrivals.has(path)) return;
    const frame = requestAnimationFrame(() => {
      const shown = currentLayout.current;
      const index = shown.entries.findIndex((entry) => entry.path === path);
      if (index >= 0)
        showRow(EntryLayout.rowOf(shown, index), still ? "instant" : "smooth");
    });
    return () => cancelAnimationFrame(frame);
  }, [room, stale, showRow, still]);
  const typeahead = useRef<{
    text: string;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ text: "", timer: null });
  const longPress = useRef<{
    timer: ReturnType<typeof setTimeout>;
    x: number;
    y: number;
  } | null>(null);
  const suppressClick = useRef(false);
  /** What the last press on an entry was made with: a finger's long-press never opens the menu. */
  const pressedWith = useRef<string | null>(null);
  const previewOnRelease = useRef<FileEntry | null>(null);

  const selectedEntries = useMemo(
    () =>
      selection.paths.size === 0
        ? []
        : layout.entries.filter((entry) => selection.paths.has(entry.path)),
    [layout.entries, selection.paths],
  );
  /** What an action on `entry` applies to: the selection when it includes `entry`. */
  const targetsFor = useCallback(
    (entry: FileEntry) =>
      selection.paths.has(entry.path) && selection.paths.size > 1
        ? selectedEntries
        : [entry],
    [selectedEntries, selection.paths],
  );

  const open = (next: EntryDialog) => onDialog(next);

  const focusEntry = (
    index: number,
    mode: "select" | "extend" | "focus" | "toggle",
  ) => {
    const path = order.paths[index];
    if (path === undefined) return;
    setFocusPath(path);
    if (mode === "select") setSelection(Selection.only(path));
    if (mode === "extend")
      setSelection((current) =>
        Selection.range(
          current.anchor === null && focusPath
            ? Selection.only(focusPath)
            : current,
          order,
          path,
          false,
        ),
      );
    if (mode === "toggle")
      setSelection((current) => Selection.toggle(current, path));
    pendingFocus.current = path;
    virtual.revealRow(EntryLayout.rowOf(layout, index));
  };

  // Keyboard moves can target rows that were not mounted yet. Focus them once they render.
  useLayoutEffect(() => {
    const path = pendingFocus.current;
    if (!path) return;
    const element = containerRef.current?.querySelector<HTMLElement>(
      `[data-entry-path="${CSS.escape(path)}"]`,
    );
    if (!element) return;
    pendingFocus.current = null;
    element.focus({ preventScroll: true });
  });

  const activate = (entry: FileEntry) => {
    if (entry.type === "dir") void navigate({ href: folderHref(entry.path) });
    else open({ action: "preview", entry });
  };

  const commandTargets = () => {
    if (selectedEntries.length > 0) return selectedEntries;
    const focused = focusIndex >= 0 ? layout.entries[focusIndex] : undefined;
    return focused ? [focused] : [];
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      !(event.target instanceof HTMLElement) ||
      !event.target.matches("[data-entry-path]")
    )
      return;
    // The menu takes focus a frame after it opens: an Escape before then is still the menu's, and
    // goes on to close it rather than clear the selection.
    if (event.key === "Escape" && menu !== null) return;
    const command = commandFor(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        repeat: event.repeat,
        isComposing: event.nativeEvent.isComposing,
      },
      {
        index: focusIndex,
        count: layout.entries.length,
        columns: layout.columns,
        vertical: (index, direction) =>
          EntryLayout.vertical(layout, index, direction),
        pageSize: virtual.rowsPerPage() * layout.columns,
        isMac: Device.isMac(),
        split:
          split.kind === "none"
            ? "none"
            : split.kind === "open" && split.focusOther
              ? "open"
              : "closed",
      },
    );
    if (!command) return;
    const focused = focusIndex >= 0 ? layout.entries[focusIndex] : undefined;
    switch (command.type) {
      case "move":
        focusEntry(command.index, command.mode);
        break;
      case "open":
        if (!focused) return;
        activate(focused);
        break;
      case "preview":
        if (!focused) return;
        if (focused.type === "dir") focusEntry(focusIndex, "toggle");
        // Open on key release: opening now moves focus into the dialog, where the release of the
        // same Space press would activate its focused button and close it again.
        else previewOnRelease.current = focused;
        break;
      case "toggle":
        if (focusIndex < 0) return;
        focusEntry(focusIndex, "toggle");
        break;
      case "selectAll":
        setSelection(Selection.all(order));
        break;
      case "clear":
        if (selection.paths.size === 0) return;
        setSelection(Selection.empty);
        break;
      case "trash": {
        const targets = commandTargets().filter(FileEntry.canTrash);
        if (targets.length === 0) return;
        open({ action: "delete", entries: targets });
        break;
      }
      case "rename": {
        const [entry, ...rest] = commandTargets();
        if (!entry || rest.length > 0 || !FileEntry.canMove(entry)) return;
        open({ action: "rename", entry });
        break;
      }
      case "help":
        setHelpOpen(true);
        break;
      case "toggleSplit":
        if (split.kind === "closed") split.open(null);
        else if (split.kind === "open") split.close();
        break;
      case "focusOtherPane":
        if (split.kind === "open") split.focusOther?.();
        break;
      case "typeahead": {
        const state = typeahead.current;
        if (state.timer) clearTimeout(state.timer);
        state.text += command.text;
        state.timer = setTimeout(() => {
          state.text = "";
          state.timer = null;
        }, 700);
        const match = typeaheadMatch(names, focusIndex, state.text);
        if (match >= 0) focusEntry(match, "select");
        break;
      }
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const onEntryClick = (
    event: MouseEvent<HTMLElement>,
    entry: FileEntry,
    index: number,
  ) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      event.preventDefault();
      return;
    }
    const mod = Device.isMac() ? event.metaKey : event.ctrlKey;
    const checkbox =
      event.target instanceof Element &&
      event.target.closest("[data-entry-check]") !== null;
    setFocusPath(entry.path);
    if (event.shiftKey) {
      event.preventDefault();
      setSelection((current) =>
        Selection.range(current, order, entry.path, mod),
      );
      return;
    }
    if (mod || checkbox || touchSelecting) {
      event.preventDefault();
      focusEntry(index, "toggle");
      return;
    }
    // A plain click opens the entry, like a link, and ends any selection.
    setSelection(Selection.empty);
    if (entry.type !== "dir") open({ action: "preview", entry });
  };

  const cancelLongPress = () => {
    if (longPress.current) clearTimeout(longPress.current.timer);
    longPress.current = null;
  };
  const onEntryPointerDown = (
    event: PointerEvent<HTMLElement>,
    index: number,
  ) => {
    pressedWith.current = event.pointerType;
    // A long-press that became a scroll ended without the click it was to suppress.
    suppressClick.current = false;
    if (event.pointerType !== "touch") return;
    cancelLongPress();
    longPress.current = {
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        longPress.current = null;
        suppressClick.current = true;
        setTouchSelecting(true);
        focusEntry(index, "toggle");
      }, longPressMs),
    };
  };
  const onEntryPointerMove = (event: PointerEvent<HTMLElement>) => {
    const start = longPress.current;
    if (
      start &&
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10
    )
      cancelLongPress();
  };

  const onContainerPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // Pressing empty space between entries clears the selection, as in desktop file managers.
    if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey)
      return;
    if (
      event.target instanceof Element &&
      event.target.closest("[data-entry-row]")
    )
      return;
    setSelection(Selection.empty);
  };

  const headerRows = useMemo(
    () =>
      layout.rows.flatMap((row, index) =>
        row.kind === "header" ? [index] : [],
      ),
    [layout],
  );
  const headersBefore = (rowIndex: number) =>
    headerRows.filter((header) => header < rowIndex).length;
  const entriesBefore = (rowIndex: number) => {
    for (let index = rowIndex; index < layout.rows.length; index++) {
      const row = layout.rows[index];
      if (row?.kind === "entries") return row.start;
    }
    return layout.entries.length;
  };
  const focusedRow =
    focusIndex >= 0 ? EntryLayout.rowOf(layout, focusIndex) : -1;
  const rendered: number[] = [];
  for (let index = virtual.range.start; index < virtual.range.end; index++)
    rendered.push(index);
  if (
    focusedRow >= 0 &&
    (focusedRow < virtual.range.start || focusedRow >= virtual.range.end)
  )
    rendered.push(focusedRow);
  const selectionActive = selection.paths.size > 0;
  // The list's one Tab stop. With nothing focused yet it is the first entry in the rendered
  // window, so Tab reaches the list after scrolling and lands on what is on screen.
  const tabStop =
    focusPath ??
    layout.entries[entriesBefore(virtual.range.start)]?.path ??
    order.paths[0] ??
    null;

  /**
   * Opening a menu on an entry focuses it and leaves the selection as it is. The menu acts on the
   * whole selection when the entry is part of one, otherwise on the entry alone.
   */
  const menuTarget = (path: string): EntryMenuTarget | null => {
    const index = order.index.get(path);
    const entry = index === undefined ? undefined : layout.entries[index];
    if (!entry) return null;
    setFocusPath(path);
    return { entry, targets: targetsFor(entry) };
  };

  // One stable handler object for every row; its methods call this render's handlers.
  const latest = useRef<EntryRowHandlers | null>(null);
  useLayoutEffect(() => {
    latest.current = {
      click: onEntryClick,
      pointerDown: onEntryPointerDown,
      pointerMove: onEntryPointerMove,
      pointerEnd: cancelLongPress,
      nativeContextMenu: (event) => {
        // A finger's long-press selects, on any device: it opens neither the item menu nor the
        // browser's link menu. Shift+F10 and the menu key send no press, and open the menu.
        if (
          suppressClick.current ||
          touchSelecting ||
          (pressedWith.current === "touch" &&
            !EntryMenu.fromKeyboard(event.nativeEvent))
        )
          event.preventDefault();
      },
      openDrawer: (entry) => {
        const target = menuTarget(entry.path);
        setMenu(target && EntryMenu.inDrawer(target));
      },
      focus: (entry) => {
        if (focusPath !== entry.path) setFocusPath(entry.path);
      },
      dragProps: (entry) => {
        const target = DropTarget.ofEntry(entry);
        return {
          ...drag.sourceProps(entry, () => targetsFor(entry)),
          ...(target && drag.targetProps(target)),
        };
      },
    };
  });
  const [handlers] = useState<EntryRowHandlers>(() => {
    const call = () => {
      if (!latest.current)
        throw new Error("Entry handlers ran before the file view rendered.");
      return latest.current;
    };
    return {
      click: (...args) => call().click(...args),
      pointerDown: (...args) => call().pointerDown(...args),
      pointerMove: (...args) => call().pointerMove(...args),
      pointerEnd: () => call().pointerEnd(),
      nativeContextMenu: (...args) => call().nativeContextMenu(...args),
      openDrawer: (...args) => call().openDrawer(...args),
      focus: (...args) => call().focus(...args),
      dragProps: (...args) => call().dragProps(...args),
    };
  });
  const multiSelection = selectedEntries.length > 1 ? selectedEntries : null;
  const dragLocked = drag.state.status === "moving";

  const renderEntry = (
    entry: FileEntry,
    index: number,
    rowIndex: number,
    position: { top: number; height: number; left?: string; width?: string },
  ) => {
    const selected = selection.paths.has(entry.path);
    return (
      <EntryRow
        key={entry.path}
        entry={entry}
        index={index}
        ariaRowIndex={index + headersBefore(rowIndex) + 1}
        view={view}
        selected={selected}
        selectionActive={selectionActive}
        tabbable={entry.path === tabStop}
        dragging={drag.isDragging(entry)}
        dropState={drag.dropState(entry.path)}
        dragLocked={dragLocked}
        touch={coarse}
        canDrag={canDrag}
        selectionTargets={selected ? multiSelection : null}
        menuOpen={menu?.entry.path === entry.path}
        arrived={Arrivals.has(entry.path)}
        actions={actions}
        handlers={handlers}
        renderName={renderName}
        renderDetails={view === "list" ? listColumns?.details : undefined}
        {...position}
      />
    );
  };

  // The bar covers the breadcrumb, whose folders take drops: it steps aside during a drag and
  // returns, with the selection unchanged, when the drag ends however it ends.
  const bar =
    selectionActive && drag.state.status !== "dragging" ? (
      <SelectionBar
        targets={selectedEntries}
        total={layout.entries.length}
        floating={!selectionSlot}
        actions={actions}
        moveUp={moveUp}
        onOpen={open}
        onSelectAll={() => setSelection(Selection.all(order))}
        onClear={() => setSelection(Selection.empty)}
        other={other}
        compact={compact}
      />
    ) : null;

  return (
    <>
      {dragHint && <DragHint drag={drag} />}
      {dragHint && drag.state.status === "moving" && (
        <p role="status" className="sr-only">
          {drag.state.operation === "copy" ? "Copying" : "Moving"}{" "}
          {drag.state.sources.length === 1
            ? drag.state.sources[0]?.name
            : `${drag.state.sources.length} items`}
          …
        </p>
      )}
      <p id={keyboardHint} className="sr-only">
        Use arrow keys to move, Enter to open, and question mark for keyboard
        shortcuts.
      </p>
      {view === "list" && listColumns?.header}
      <EntryMenuHost
        menu={menu}
        onMenuChange={setMenu}
        resolve={menuTarget}
        actions={actions}
        open={open}
        moveUp={moveUp}
        openInOtherPane={
          split.kind === "open"
            ? split.openInOther
            : split.kind === "closed"
              ? split.open
              : null
        }
        onClosed={() => {
          // Actions that open a dialog move focus there. Otherwise return it to the entry.
          if (
            document.activeElement &&
            document.activeElement !== document.body
          )
            return;
          if (focusPath)
            containerRef.current
              ?.querySelector<HTMLElement>(
                `[data-entry-path="${CSS.escape(focusPath)}"]`,
              )
              ?.focus();
        }}
      >
        <div
          ref={containerRef}
          inert={stale}
          aria-busy={stale}
          role="grid"
          aria-label={label}
          aria-multiselectable="true"
          aria-rowcount={layout.entries.length + headerRows.length}
          aria-colcount={1}
          aria-describedby={keyboardHint}
          // Fades only when loading takes long enough to notice.
          className={cn(
            "relative transition-[opacity,translate]",
            stale && "opacity-60 delay-300",
            closesTitle && "motion-safe:starting:translate-y-(--title-space)",
          )}
          style={{
            // Below the last row, room for toasts to cover (see `useVirtualRows`).
            height: layout.height + virtual.room,
            "--title-space": `${entryGeometry.header.height + entryGeometry.header.gap}px`,
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => {
            const entry = previewOnRelease.current;
            if (event.key !== " " || !entry) return;
            previewOnRelease.current = null;
            event.preventDefault();
            open({ action: "preview", entry });
          }}
          onPointerDown={onContainerPointerDown}
          // Sooner still when a row is pointed at or focused.
          onPointerOver={preloadPreview}
          onFocus={preloadPreview}
        >
          {rendered.map((rowIndex) => {
            const row = layout.rows[rowIndex];
            if (!row) return null;
            const position = {
              position: "absolute",
              top: row.top,
              left: 0,
              right: 0,
              height: row.height,
            } as const;
            if (row.kind === "header")
              return (
                <div
                  key={`header:${row.title}`}
                  role="row"
                  data-shape="section-title"
                  aria-rowindex={
                    entriesBefore(rowIndex) + headersBefore(rowIndex) + 1
                  }
                  style={position}
                >
                  <h2
                    role="columnheader"
                    className={cn(
                      EntryShape.title,
                      row.mark && "flex items-center gap-2",
                    )}
                  >
                    {row.mark === "person" && (
                      <span aria-hidden className={EntryShape.titleMark}>
                        {row.title.charAt(0).toUpperCase()}
                      </span>
                    )}
                    {row.title}
                  </h2>
                </div>
              );
            if (view === "list") {
              const entry = layout.entries[row.start];
              return entry
                ? renderEntry(entry, row.start, rowIndex, {
                    top: row.top,
                    height: row.height,
                  })
                : null;
            }
            // Cards are positioned one by one, without row wrappers, so a change in column count only
            // restyles them. Remounting under a new wrapper would drop focus and in-flight clicks.
            const { gap } = entryGeometry.grid;
            const columns = layout.columns;
            // While the sidebar slides the cards keep their width, so no name re-wraps on the way.
            const width =
              gridTrack.heldWidth === null
                ? `((100% - ${(columns - 1) * gap}px) / ${columns})`
                : `(${(gridTrack.heldWidth - (columns - 1) * gap) / columns}px)`;
            return layout.entries
              .slice(row.start, row.start + row.count)
              .map((entry, offset) =>
                renderEntry(entry, row.start + offset, rowIndex, {
                  top: row.top,
                  height: row.height,
                  width: `calc${width}`,
                  left: `calc(${width} * ${offset} + ${offset * gap}px)`,
                }),
              );
          })}
        </div>
      </EntryMenuHost>
      {bar && (selectionSlot ? createPortal(bar, selectionSlot) : bar)}
      {helpWanted && (
        <ShortcutHelp
          open={helpOpen}
          onOpenChange={setHelpOpen}
          onClosed={() => {
            if (!focusPath) return;
            containerRef.current
              ?.querySelector<HTMLElement>(
                `[data-entry-path="${CSS.escape(focusPath)}"]`,
              )
              ?.focus();
          }}
        />
      )}
      {dialog?.action === "preview" ? (
        <PreviewDialog
          entry={dialog.entry}
          entries={previewable}
          onNavigate={(entry) => onDialog({ action: "preview", entry })}
          onClose={() => onDialog(null)}
        />
      ) : dialog?.action === "share" ? (
        <SharingDialog entry={dialog.entry} onClose={() => onDialog(null)} />
      ) : dialog?.action === "shareItems" ? (
        <ShareItemsDialog
          entries={dialog.entries}
          onClose={() => onDialog(null)}
        />
      ) : dialog?.action === "versions" ? (
        <VersionsDialog entry={dialog.entry} onClose={() => onDialog(null)} />
      ) : (
        (dialog?.action === "rename" || dialog?.action === "delete") && (
          <EditEntryDialog
            key={
              dialog.action === "rename"
                ? `rename:${dialog.entry.path}`
                : dialog.action
            }
            dialog={dialog}
            actions={actions}
            onClose={() => onDialog(null)}
          />
        )
      )}
    </>
  );
}
