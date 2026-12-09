import { LearnedWidth } from "./learned-width";

/**
 * How a dragged edge stands toward a panel's learned width:
 * - `free`: the edge follows the hand;
 * - `held`: the hand is within the snap zone, and the edge holds at the learned width. `still`
 *   is where the hand rests and `since` when it came to rest there (ms, from `performance.now`);
 *   `hand` is the hand's latest position;
 * - `loose`: the hand rested in the zone long enough to let go of the snap; for the rest of the
 *   drag the edge follows the hand from the learned width, offset by how far it moved since
 *   `from`, and never catches again.
 */
export type WidthSnap =
  | { readonly kind: "free" }
  | {
      readonly kind: "held";
      readonly still: number;
      readonly since: number;
      readonly hand: number;
    }
  | { readonly kind: "loose"; readonly from: number };

/** Where a drag's edge goes for one move of the hand. `caught` is true when it just snapped. */
export type SnapStep = {
  readonly snap: WidthSnap;
  readonly edge: number;
  readonly caught: boolean;
};

const start: WidthSnap = { kind: "free" };

/**
 * The edge for the hand at `hand`, toward `target` (the learned width, or null when none), with a
 * snap zone of `zone` either side of it; all in the same units as the hand. Resting
 * `LearnedWidth.tuning.dwellMs` in the zone lets go: moving more than a sixth of the zone starts
 * the wait again.
 */
function follow(
  snap: WidthSnap,
  hand: number,
  target: number | null,
  zone: number,
  now: number,
): SnapStep {
  if (target === null) return { snap: start, edge: hand, caught: false };
  if (snap.kind === "loose")
    return { snap, edge: target + (hand - snap.from), caught: false };
  if (Math.abs(hand - target) > zone)
    return { snap: start, edge: hand, caught: false };
  if (snap.kind === "free")
    return {
      snap: { kind: "held", still: hand, since: now, hand },
      edge: target,
      caught: true,
    };
  if (now - snap.since >= LearnedWidth.tuning.dwellMs) {
    const from = snap.hand;
    return {
      snap: { kind: "loose", from },
      edge: target + (hand - from),
      caught: false,
    };
  }
  const moved = Math.abs(hand - snap.still) > zone / 6;
  return {
    snap: moved
      ? { kind: "held", still: hand, since: now, hand }
      : { ...snap, hand },
    edge: target,
    caught: false,
  };
}

/** One short tap of the phone's motor as the edge catches, where the browser has one and allows it. */
function buzz() {
  try {
    if ("vibrate" in navigator) navigator.vibrate(8);
  } catch {
    // Not allowed here: the catch is still felt in the edge's hold.
  }
}

export const WidthSnap = { start, follow, buzz } as const;
