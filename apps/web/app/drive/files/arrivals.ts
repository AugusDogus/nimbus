/** How long after a transfer its items count as just arrived, in ms: their highlight's length. */
const freshMs = 1700;

const arrived = new Map<string, number>();

/**
 * Items New made or the person dropped, which the listing showing them scrolls to once. `waiting`
 * until a listing shows one of them, then `shown`; `dropped` when the person scrolls first, so the
 * page stays where they put it. Items a batch adds later, such as the rest of an upload, are only highlighted.
 */
type Batch = { paths: Set<string>; state: "waiting" | "shown" | "dropped" };

/** The batch a listing should scroll to; a later one replaces it. */
let pending: Batch | null = null;
let version = 0;
const listeners = new Set<() => void>();
const changed = () => {
  version++;
  for (const listener of listeners) listener();
};

const scrollKeys = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);
const scrollGesture = (event: Event) => {
  if (event instanceof KeyboardEvent) {
    if (!scrollKeys.has(event.key)) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || target.closest("input, textarea, select"))
    )
      return;
  }
  Arrivals.personScrolled();
};
const gestures = ["wheel", "touchmove", "keydown"] as const;
/** Watch for the person scrolling while a batch waits, and only then. */
const watchGestures = (on: boolean) => {
  if (typeof window === "undefined") return;
  for (const type of gestures)
    if (on)
      window.addEventListener(type, scrollGesture, {
        capture: true,
        passive: true,
      });
    else window.removeEventListener(type, scrollGesture, { capture: true });
};
const settle = (batch: Batch, state: "shown" | "dropped") => {
  batch.state = state;
  if (pending !== batch) return;
  pending = null;
  watchGestures(false);
  changed();
};

/**
 * Items a transfer, upload or New just put in a folder, by path, so their rows there are
 * highlighted once as the listing shows them: the person sees where what arrived landed. What
 * New made or the person dropped is also scrolled to (see `batch`).
 */
export const Arrivals = {
  record(paths: readonly string[]) {
    const now = performance.now();
    for (const path of paths) arrived.set(path, now);
    changed();
  },
  /**
   * Whether the item at `path` arrived moments ago; its row is highlighted as it shows. Items
   * waiting to be scrolled to are highlighted once they are, so the person sees it.
   */
  has(path: string): boolean {
    if (pending?.paths.has(path)) return false;
    const at = arrived.get(path);
    if (at === undefined) return false;
    if (performance.now() - at <= freshMs) return true;
    arrived.delete(path);
    return false;
  },
  /**
   * A batch of items to show as they arrive: each call with what has landed highlights it, and
   * the first listing to show any of it scrolls to the first of them in its order, unless the
   * person scrolls before then. One per New folder, upload or drop.
   */
  batch(): (paths: readonly string[]) => void {
    const batch: Batch = { paths: new Set(), state: "waiting" };
    return (paths) => {
      if (batch.state === "waiting") {
        for (const path of paths) batch.paths.add(path);
        if (pending === null) watchGestures(true);
        else if (pending !== batch) pending.state = "dropped";
        pending = batch;
      }
      Arrivals.record(paths);
    };
  },
  /**
   * A batch for files dropped from the computer into `destination`, with the folders listings
   * show: in one of them, each item as it lands; dropped on a folder's row there, that folder.
   * Elsewhere, such as on a breadcrumb above, nothing is shown.
   */
  dropped(
    destination: string,
    shown: readonly string[],
  ): ((paths: readonly string[]) => void) | undefined {
    if (shown.includes(destination)) return Arrivals.batch();
    const parent = destination.split("/").slice(0, -1).join("/");
    if (!shown.includes(parent)) return undefined;
    const arrive = Arrivals.batch();
    return () => arrive([destination]);
  },
  /** Changes whenever what to highlight or scroll to does; for `useSyncExternalStore`. */
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  version: () => version,
  /** The index in `order` to scroll to: the first item of the waiting batch there, or -1. */
  toShow(order: readonly { path: string }[]): number {
    const batch = pending;
    if (!batch) return -1;
    return order.findIndex((entry) => batch.paths.has(entry.path));
  },
  /** A listing scrolled to the waiting batch: its highlight starts now, as it comes into view. */
  shown() {
    const batch = pending;
    if (!batch) return;
    settle(batch, "shown");
    Arrivals.record([...batch.paths]);
  },
  /** The person scrolled: nothing waiting is scrolled to, though it is still highlighted. */
  personScrolled() {
    if (pending) settle(pending, "dropped");
  },
} as const;
