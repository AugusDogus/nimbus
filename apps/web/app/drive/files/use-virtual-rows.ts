import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { ToastStack } from "@/lib/toast";
import { EntryLayout } from "./entry-layout";

/** Rows rendered beyond the viewport on each side, in pixels. Covers fast flings between frames. */
const overscan = 800;
/** Rows rendered before the browser has measured anything, including during SSR. */
const initialRows = 40;
/**
 * Folders up to this size render every row. Mounting them costs little, and keeping every name in
 * the DOM preserves the browser's find-in-page. Larger folders render only the visible window.
 */
export const fullRenderLimit = 300;

// Scroll positions by folder and view, kept for client-side navigation within this tab.
const savedScroll = new Map<string, number>();
// The first list after a page load renders under whatever scroll position the browser or the user
// already set. Later lists come from client-side navigation and start at the top.
let navigated = false;

function scrollParent(element: HTMLElement): HTMLElement {
  for (
    let parent = element.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") return parent;
  }
  return document.scrollingElement instanceof HTMLElement
    ? document.scrollingElement
    : document.documentElement;
}

type Range = { start: number; end: number };

/** How much of the bottom of `scroller`'s visible area the toasts shown cover, in px. */
function toastCover(scroller: HTMLElement): number {
  const area = ToastStack.area();
  if (!area) return 0;
  // The page's own scroller is the window; its box is the whole page.
  const page = scroller === document.scrollingElement;
  const box = scroller.getBoundingClientRect();
  const left = page ? 0 : box.left + scroller.clientLeft;
  const right = left + scroller.clientWidth;
  if (area.right <= left || area.left >= right) return 0;
  const bottom =
    (page ? 0 : box.top + scroller.clientTop) + scroller.clientHeight;
  return Math.max(0, bottom - area.top);
}

/**
 * The room to keep below a list's last row, given the room `needed` for toasts to cover only
 * space below it and how far the scroller's end is out of view below (`hidden`): it grows at once,
 * which moves nothing, and shrinks only by what is out of view, so rows never move as toasts come
 * and go. What it keeps once they are gone goes as the person scrolls up.
 */
export function keptRoom(current: number, needed: number, hidden: number) {
  return Math.max(needed, current - Math.max(0, hidden));
}

/**
 * Window a fixed-geometry layout against its nearest scrolling ancestor. Returns the row range to
 * render and helpers to reveal a row below sticky headers. `restoreKey` restores the scroll
 * position when returning to a folder and starts new folders at the top.
 */
export function useVirtualRows<T>({
  layout,
  containerRef,
  obstructionRef,
  restoreKey,
  scrollerKey,
}: {
  layout: EntryLayout<T>;
  containerRef: RefObject<HTMLElement | null>;
  /** Sticky content covering the top of the scroller, such as the toolbar. */
  obstructionRef: RefObject<HTMLElement | null>;
  restoreKey: string;
  /**
   * Changes when the scroller may: on phones a folder alone scrolls with the page, and as a pane
   * of a split view it scrolls on its own.
   */
  scrollerKey?: unknown;
}) {
  const renderAll = layout.entries.length <= fullRenderLimit;
  const [windowed, setRange] = useState<Range>(() => ({
    start: 0,
    end: Math.min(layout.rows.length, initialRows),
  }));
  const range = renderAll ? { start: 0, end: layout.rows.length } : windowed;
  const scrollerRef = useRef<HTMLElement | null>(null);
  const [room, setRoom] = useState(0);
  const layoutRef = useRef(layout);
  useLayoutEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  const geometry = useCallback(() => {
    const container = containerRef.current;
    const scroller = scrollerRef.current;
    if (!container || !scroller) return null;
    const offset =
      container.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop;
    // Measured only when revealing or paging, not on every scroll frame. The scroller's own sticky
    // children, such as the page header, cover rows too, also on pages without a toolbar.
    const obstruction = () =>
      Math.max(
        0,
        ...[
          obstructionRef.current,
          ...Array.from(scroller.children).filter(
            (child) => getComputedStyle(child).position === "sticky",
          ),
        ].map((element) =>
          element
            ? element.getBoundingClientRect().bottom -
              scroller.getBoundingClientRect().top
            : 0,
        ),
      );
    return { container, scroller, offset, obstruction };
  }, [containerRef, obstructionRef]);

  const update = useCallback(() => {
    const measured = geometry();
    if (!measured) return;
    const top = measured.scroller.scrollTop - measured.offset;
    const next = EntryLayout.rangeAt(
      layoutRef.current,
      top - overscan,
      top + measured.scroller.clientHeight + overscan,
    );
    setRange((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  }, [geometry]);

  /** Keep room below the last row for toasts covering the scroller's end (see `keptRoom`). */
  const fitRoom = useCallback(() => {
    const measured = geometry();
    if (!measured) return;
    const { scroller, container, offset } = measured;
    const { scrollHeight, scrollTop, clientHeight } = scroller;
    // The room below the list besides what it keeps, such as space for a floating button.
    const below = scrollHeight - offset - container.offsetHeight;
    const needed = Math.max(0, toastCover(scroller) - below);
    setRoom((current) =>
      keptRoom(current, needed, scrollHeight - scrollTop - clientHeight),
    );
  }, [geometry]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const scroller = scrollParent(container);
    scrollerRef.current = scroller;
    const saved = savedScroll.get(restoreKey);
    if (saved !== undefined) scroller.scrollTop = saved;
    else if (navigated) scroller.scrollTop = 0;
    navigated = true;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
        fitRoom();
        savedScroll.set(restoreKey, scroller.scrollTop);
      });
    };
    update();
    fitRoom();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    observer.observe(container);
    const stopToasts = ToastStack.subscribe(schedule);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      observer.disconnect();
      stopToasts();
    };
  }, [containerRef, restoreKey, scrollerKey, update, fitRoom]);

  // A new layout (sorting, resizing columns, live updates) changes which rows are visible.
  useEffect(update, [layout, update]);

  /** Scroll the minimum distance that shows `rowIndex` fully below sticky content. */
  const revealRow = useCallback(
    (rowIndex: number) => {
      const measured = geometry();
      const row = layoutRef.current.rows[rowIndex];
      if (!measured || !row) return;
      const { scroller, offset, obstruction } = measured;
      const top = offset + row.top;
      const bottom = top + row.height;
      const visibleTop =
        scroller.scrollTop + Math.min(obstruction(), scroller.clientHeight / 2);
      if (top < visibleTop) scroller.scrollTop -= visibleTop - top + 8;
      else if (bottom > scroller.scrollTop + scroller.clientHeight)
        scroller.scrollTop = bottom - scroller.clientHeight + 8;
      update();
    },
    [geometry, update],
  );

  /**
   * Scroll `rowIndex` to the middle of the area between sticky content and any toasts, unless it
   * shows fully there already: to point out an item, where `revealRow` follows the keyboard.
   */
  const showRow = useCallback(
    (rowIndex: number, behavior: ScrollBehavior) => {
      const measured = geometry();
      const row = layoutRef.current.rows[rowIndex];
      if (!measured || !row) return;
      const { scroller, offset, obstruction } = measured;
      const top = offset + row.top;
      const covered = Math.min(obstruction(), scroller.clientHeight / 2);
      const toasts = Math.min(toastCover(scroller), scroller.clientHeight / 4);
      const visible = scroller.clientHeight - covered - toasts;
      if (
        top >= scroller.scrollTop + covered &&
        top + row.height <= scroller.scrollTop + covered + visible
      )
        return;
      scroller.scrollTo({
        top: Math.max(0, top - covered - (visible - row.height) / 2),
        behavior,
      });
      update();
    },
    [geometry, update],
  );

  /** Rows that fit in the visible area, for PageUp and PageDown. */
  const rowsPerPage = useCallback(() => {
    const measured = geometry();
    const row = layoutRef.current.rows.find(
      (candidate) => candidate.kind === "entries",
    );
    if (!measured || !row) return 1;
    return Math.max(
      1,
      Math.floor(
        (measured.scroller.clientHeight - measured.obstruction()) /
          (row.height + 4),
      ),
    );
  }, [geometry]);

  /** Layout coordinates of a viewport point, for hit-testing pointer gestures. */
  const toLayout = useCallback(
    (clientX: number, clientY: number) => {
      const container = containerRef.current;
      if (!container) return null;
      const rect = container.getBoundingClientRect();
      return {
        x: clientX - rect.left,
        y: clientY - rect.top,
        width: rect.width,
      };
    },
    [containerRef],
  );

  return {
    range,
    room,
    revealRow,
    showRow,
    rowsPerPage,
    toLayout,
    scrollerRef,
  };
}
