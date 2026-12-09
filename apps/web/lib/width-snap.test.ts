import { describe, expect, it } from "bun:test";
import { WidthSnap, type WidthSnap as Snap } from "./width-snap";

const zone = 10;
const target = 300;

/** Runs the hand through `moves` ([position, time]) and returns each edge and the final state. */
function drag(
  moves: readonly (readonly [number, number])[],
  at: number | null = target,
) {
  let snap: Snap = WidthSnap.start;
  const edges: number[] = [];
  const caught: number[] = [];
  for (const [hand, now] of moves) {
    const step = WidthSnap.follow(snap, hand, at, zone, now);
    snap = step.snap;
    edges.push(step.edge);
    if (step.caught) caught.push(hand);
  }
  return { edges, caught, snap };
}

describe("WidthSnap.follow", () => {
  it("follows the hand when nothing is learned", () => {
    expect(
      drag(
        [
          [250, 0],
          [300, 10],
          [305, 20],
        ],
        null,
      ).edges,
    ).toEqual([250, 300, 305]);
  });

  it("holds at the learned width inside the zone, and lets go outside it", () => {
    const { edges, caught } = drag([
      [280, 0],
      [291, 10],
      [295, 20],
      [309, 30],
      [311, 40],
    ]);
    expect(edges).toEqual([280, 300, 300, 300, 311]);
    expect(caught).toEqual([291]);
  });

  it("catches again on the way back in while it has not been let go", () => {
    const { edges, caught } = drag([
      [295, 0],
      [320, 10],
      [305, 20],
    ]);
    expect(edges).toEqual([300, 320, 300]);
    expect(caught).toEqual([295, 305]);
  });

  it("lets go after a rest in the zone, then follows the hand from the learned width for the rest of the drag", () => {
    const { edges, snap } = drag([
      [296, 0],
      [297, 100],
      [303, 400],
      [306, 410],
      [250, 420],
      [298, 430],
    ]);
    expect(edges).toEqual([300, 300, 306, 309, 253, 301]);
    expect(snap).toEqual({ kind: "loose", from: 297 });
  });

  it("starts the wait again when the hand moves more than a sixth of the zone", () => {
    const { edges } = drag([
      [292, 0],
      [295, 200],
      [296, 450],
      [297, 520],
    ]);
    // Moved 3 px at 200 ms, so the rest began then: still held at 450, let go by 520.
    expect(edges).toEqual([300, 300, 300, 301]);
  });
});
