import type { ContentHit } from "./content-index";
import type { VectorHit } from "./content-vectors";

/**
 * Search inside files by words and by meaning at once: the files the word index ranks (BM25)
 * and the files whose passages are nearest a search's vector (content-vectors.ts), fused by
 * reciprocal rank (Cormack et al., 2009): each file scores 1 / (K + rank) in each list it is in,
 * ranks counted from 1, and files are shown best score first, ties by id. Ranks, not scores, so
 * neither list's scale matters.
 */

/** Where a file's best passage is in its text, `start` to `end`. */
export type Passage = { start: number; end: number };

/** Why a file was found: by its words, by the meaning of a passage, or both. */
export type ContentMatch =
  | { type: "words" }
  | { type: "meaning"; passage: Passage }
  | { type: "both"; passage: Passage };

/** A file found inside, by words (content-index.ts) or meaning or both, and how. */
export type FusedHit = ContentHit & { match: ContentMatch };

/** A file's nearest passage to a search, and how similar it is (cosine). */
export type MeaningHit = {
  id: number;
  path: string;
  passage: Passage;
  similarity: number;
};

/** The usual constant: lower ranks still count, a little. */
export const K = 60;

/**
 * How similar a passage must be to a search to find its file by meaning alone. On SciFact
 * claims and abstracts with all-MiniLM-L6-v2, 99% of relevant abstracts' best passages scored
 * at least 0.35, and 29 of 30 searches unrelated to the corpus had no passage that did.
 */
export const MEANING_FLOOR = 0.35;

/** Each file's nearest passage among `hits` (nearest first), files in order, as similar as `floor`. */
function nearestPerFile(
  hits: readonly VectorHit[],
  floor = MEANING_FLOOR,
): MeaningHit[] {
  const seen = new Set<number>();
  const files: MeaningHit[] = [];
  for (const hit of hits) {
    if (hit.similarity < floor || seen.has(hit.doc)) continue;
    seen.add(hit.doc);
    files.push({
      id: hit.doc,
      path: hit.path,
      passage: { start: hit.start, end: hit.end },
      similarity: hit.similarity,
    });
  }
  return files;
}

/**
 * The files of both lists, best fused score first. `words` and `meaning` are each best first;
 * a file in both is found by both, with its passage for the snippet.
 */
function rank(
  words: readonly ContentHit[],
  meaning: readonly MeaningHit[],
): FusedHit[] {
  const fused = new Map<number, { hit: FusedHit; score: number }>();
  words.forEach((file, index) => {
    fused.set(file.id, {
      hit: { id: file.id, path: file.path, match: { type: "words" } },
      score: 1 / (K + index + 1),
    });
  });
  meaning.forEach((file, index) => {
    const score = 1 / (K + index + 1);
    const both = fused.get(file.id);
    fused.set(file.id, {
      hit: {
        id: file.id,
        path: file.path,
        match: both
          ? { type: "both", passage: file.passage }
          : { type: "meaning", passage: file.passage },
      },
      score: (both?.score ?? 0) + score,
    });
  });
  return [...fused.values()]
    .sort((a, b) => b.score - a.score || a.hit.id - b.hit.id)
    .map((each) => each.hit);
}

export const ContentFusion = { nearestPerFile, rank } as const;
