/**
 * Deterministic text for benchmarks: pseudo-words with a Zipf-like frequency, in sentences and
 * paragraphs, so runs compare. Shared by the content and semantic benchmarks.
 */
function create(start = 7) {
  let seed = start;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const syllables =
    "ba be bi bo bu ca ce ci co cu da de di do du fa fe fi fo fu ga ge gi go gu la le li lo lu ma me mi mo mu na ne ni no nu pa pe pi po pu ra re ri ro ru sa se si so su ta te ti to tu va ve vi vo vu".split(
      " ",
    );
  const vocabulary: string[] = [];
  const seen = new Set<string>();
  while (vocabulary.length < 40_000) {
    const length = 2 + Math.floor(random() * 3);
    let word = "";
    for (let i = 0; i < length; i++)
      word += syllables[Math.floor(random() * syllables.length)];
    if (!seen.has(word)) {
      seen.add(word);
      vocabulary.push(word);
    }
  }
  const weights = vocabulary.map((_, rank) => 1 / (rank + 1) ** 1.07);
  const cumulative = new Float64Array(vocabulary.length);
  let sum = 0;
  weights.forEach((weight, index) => {
    sum += weight;
    cumulative[index] = sum;
  });
  function word() {
    const target = random() * sum;
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((cumulative[middle] ?? 0) < target) low = middle + 1;
      else high = middle;
    }
    return vocabulary[low] ?? "";
  }
  function sentence() {
    const words = Array.from({ length: 6 + Math.floor(random() * 14) }, word);
    return `${words.join(" ")}.`;
  }
  function text(bytes: number) {
    const parts: string[] = [];
    let size = 0;
    while (size < bytes) {
      const paragraph = Array.from(
        { length: 2 + Math.floor(random() * 5) },
        sentence,
      ).join(" ");
      parts.push(paragraph);
      size += paragraph.length + 2;
    }
    return parts.join("\n\n");
  }
  /** About 7 KB on average, a few much larger. */
  const textSize = () => Math.round(Math.exp(7.6 + random() * 1.6) + 200);
  return { random, vocabulary, word, sentence, text, textSize };
}

export const SyntheticText = { create } as const;
