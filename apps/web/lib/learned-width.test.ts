import { describe, expect, it } from "bun:test";
import { LearnedWidth, type WidthSample } from "./learned-width";

/** Let-gos at `widths`, a minute apart, so none corrects the one before. */
const history = (widths: readonly number[]) =>
  widths.reduce<WidthSample[]>(
    (samples, width, i) => LearnedWidth.record(samples, width, i * 60_000),
    [],
  );

const learned = (widths: readonly number[]) =>
  LearnedWidth.of(history(widths))?.width ?? null;

describe("LearnedWidth.of", () => {
  it("learns nothing from no let-gos", () => {
    expect(LearnedWidth.of([])).toBeNull();
  });

  it("learns a width once about three let-gos agree", () => {
    expect(learned([300])).toBeNull();
    expect(learned([300, 302])).toBeNull();
    expect(learned([300, 302, 298])).toBe(300);
  });

  it("needs the let-gos near the top to carry enough weight", () => {
    // Scattered let-gos never agree enough.
    expect(learned([200, 240, 280, 320, 360])).toBeNull();
    // Three that agree, long ago, have faded below the threshold behind newer strays.
    expect(learned([300, 300, 300, 200, 360, 240])).toBeNull();
  });

  it("follows a newer habit, the recent let-gos weighing more", () => {
    expect(learned([300, 300, 300])).toBe(300);
    // Two newer let-gos already make the taller hill, but not yet one that counts.
    expect(learned([300, 300, 300, 340, 340])).toBeNull();
    expect(learned([300, 300, 300, 340, 340, 340])).toBe(340);
  });

  it("stays put while new tops land within the snap radius of it", () => {
    expect(learned([300, 300, 300, 306, 306, 306, 306, 306])).toBe(300);
    expect(learned([300, 300, 300, 330, 330, 330, 330])).toBe(330);
  });

  it("gives the same answer for the same history", () => {
    const widths = [340, 344, 338, 250, 342, 296, 200, 290, 294, 358, 292];
    expect(learned(widths)).toBe(learned(widths));
    expect(learned(widths)).toBe(293);
  });
});

describe("LearnedWidth.record", () => {
  it("replaces the last let-go when the next comes within the correction window", () => {
    const first = LearnedWidth.record([], 300, 1_000);
    expect(LearnedWidth.record(first, 320, 2_999)).toEqual([
      { width: 320, at: 2_999 },
    ]);
    expect(LearnedWidth.record(first, 320, 3_000)).toEqual([
      { width: 300, at: 1_000 },
      { width: 320, at: 3_000 },
    ]);
  });

  it("keeps the last 40 let-gos", () => {
    const samples = history(Array.from({ length: 45 }, (_, i) => 200 + i));
    expect(samples).toHaveLength(40);
    expect(samples[0]?.width).toBe(205);
    expect(samples.at(-1)?.width).toBe(244);
  });
});

describe("LearnedWidth.parse", () => {
  it("reads a stored list of let-gos", () => {
    expect(LearnedWidth.parse([{ width: 300, at: 5, extra: true }])).toEqual([
      { width: 300, at: 5 },
    ]);
  });

  it("treats anything else as no history", () => {
    for (const stored of [
      null,
      "300",
      { width: 300, at: 5 },
      [{ width: "300", at: 5 }],
      [{ width: 300 }],
      [
        { width: 300, at: 5 },
        { width: Number.NaN, at: 6 },
      ],
    ])
      expect(LearnedWidth.parse(stored)).toEqual([]);
  });

  it("keeps no more than 40 let-gos", () => {
    const stored = Array.from({ length: 50 }, (_, i) => ({ width: i, at: i }));
    expect(LearnedWidth.parse(stored)).toHaveLength(40);
  });
});
