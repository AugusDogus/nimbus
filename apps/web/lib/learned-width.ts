/** One let-go of a panel's edge: the width it was left at, in pixels, and when, in ms. */
export type WidthSample = { readonly width: number; readonly at: number };

/**
 * The width a person keeps returning a panel to, learned from where they let its edge go, and
 * how much recent weight backs it.
 *
 * Each let-go adds a bell of `spread` around its width, weighed by how recent it is: a let-go's
 * weight halves every `halfLife` let-gos after it, so a new habit takes over within a few. The
 * learned width is the top of the tallest hill those bells make, once the let-gos near it weigh
 * `minSupport` (about three that agree), and it stays put while each new top lands within
 * `snapPx` of it.
 */
export type LearnedWidth = { readonly width: number; readonly support: number };

const tuning = {
  /** How far one let-go's bell spreads, in px (its standard deviation). */
  spread: 8,
  /** How close the edge must come to the learned width to catch there, in screen px. */
  snapPx: 10,
  /** Let-gos after which one weighs half as much. */
  halfLife: 5,
  /** The weight of let-gos near a top before it counts as learned. */
  minSupport: 2.5,
  /** A let-go this soon after the last one, in ms, corrects it rather than adding another. */
  correctionMs: 2000,
  /** How many let-gos are kept. */
  keep: 40,
  /** How long resting in the snap zone lets go of the snap, in ms. */
  dwellMs: 300,
} as const;

const weights = (samples: readonly WidthSample[]) =>
  samples.map((_, i) => 0.5 ** ((samples.length - 1 - i) / tuning.halfLife));

function density(
  samples: readonly WidthSample[],
  weight: readonly number[],
  x: number,
) {
  let sum = 0;
  samples.forEach((sample, i) => {
    const d = x - sample.width;
    sum +=
      (weight[i] ?? 0) *
      Math.exp(-(d * d) / (2 * tuning.spread * tuning.spread));
  });
  return sum;
}

/** The weight of the let-gos within two spreads of `x`. */
function support(
  samples: readonly WidthSample[],
  weight: readonly number[],
  x: number,
) {
  let sum = 0;
  samples.forEach((sample, i) => {
    if (Math.abs(sample.width - x) <= 2 * tuning.spread) sum += weight[i] ?? 0;
  });
  return sum;
}

/** The top of the curve on a 1 px grid between the narrowest and widest let-go. */
function peak(samples: readonly WidthSample[]): LearnedWidth {
  const weight = weights(samples);
  const widths = samples.map((sample) => sample.width);
  let best = Math.floor(Math.min(...widths));
  let top = -1;
  for (let x = best; x <= Math.ceil(Math.max(...widths)); x++) {
    const d = density(samples, weight, x);
    if (d > top) {
      top = d;
      best = x;
    }
  }
  return { width: best, support: support(samples, weight, best) };
}

/**
 * The learned width, or null until a hill carries enough weight. Replayed from the first let-go,
 * so the same history always gives the same answer.
 */
function of(samples: readonly WidthSample[]): LearnedWidth | null {
  let current: LearnedWidth | null = null;
  for (let n = 1; n <= samples.length; n++) {
    const seen = samples.slice(0, n);
    const top = peak(seen);
    if (top.support < tuning.minSupport) current = null;
    else if (current && Math.abs(top.width - current.width) <= tuning.snapPx)
      current = {
        width: current.width,
        support: support(seen, weights(seen), current.width),
      };
    else current = top;
  }
  return current;
}

/** Adds a let-go; one soon after the last replaces it, as a correction. Keeps the last `keep`. */
function record(
  samples: readonly WidthSample[],
  width: number,
  at: number,
): WidthSample[] {
  const last = samples.at(-1);
  const kept =
    last && at - last.at < tuning.correctionMs ? samples.slice(0, -1) : samples;
  return [...kept, { width, at }].slice(-tuning.keep);
}

const isSample = (value: unknown): value is WidthSample =>
  typeof value === "object" &&
  value !== null &&
  "width" in value &&
  "at" in value &&
  typeof value.width === "number" &&
  Number.isFinite(value.width) &&
  typeof value.at === "number" &&
  Number.isFinite(value.at);

/** Stored let-gos, or none: anything but a list of samples is no history. */
function parse(value: unknown): WidthSample[] {
  if (!Array.isArray(value) || !value.every(isSample)) return [];
  return value.map(({ width, at }) => ({ width, at })).slice(-tuning.keep);
}

/** The let-gos this browser kept under `key`; storage can be blocked, cleared or hold another shape. */
function load(key: string): WidthSample[] {
  try {
    return parse(JSON.parse(localStorage.getItem(key) ?? "null"));
  } catch {
    return [];
  }
}

/** Keeps the let-gos under `key`. A browser that refuses storage learns afresh next time. */
function save(key: string, samples: readonly WidthSample[]) {
  try {
    localStorage.setItem(key, JSON.stringify(samples));
  } catch {
    // Without storage the panel still resizes; it only does not learn across visits.
  }
}

export const LearnedWidth = {
  tuning,
  of,
  record,
  parse,
  load,
  save,
} as const;
