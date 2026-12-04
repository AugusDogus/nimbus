import type { WordPiece } from "./content-wordpiece";

/**
 * A file's text cut into passages the embedding model reads whole: windows of whole words of at
 * most `MAX_PIECES` pieces, each but the first starting about `OVERLAP` pieces before the last
 * one ended, so a sentence cut at a window's end is whole in the next. `start` and `end` are the
 * passage's span in the text (UTF-16 units); `ids` are the model's input, with its start and end
 * markers.
 */
export type Chunk = { start: number; end: number; ids: number[] };

/** The model reads 256 pieces at most (all-MiniLM-L6-v2's training length), markers included. */
export const MAX_PIECES = 254;
export const OVERLAP = 32;
/**
 * Bumped when passages are cut differently, as their spans and vectors change: stored with the
 * vectors (content-vectors.ts), so every file is embedded again.
 */
export const CHUNKER_VERSION = 1;

function of(
  text: string,
  tokenizer: WordPiece,
  maxPieces = MAX_PIECES,
  overlap = OVERLAP,
): Chunk[] {
  const words = tokenizer.words(text);
  const chunks: Chunk[] = [];
  for (let first = 0; first < words.length;) {
    const ids = [tokenizer.cls];
    let next = first;
    for (; next < words.length; next++) {
      const word = words[next]?.ids ?? [];
      if (ids.length - 1 + word.length > maxPieces && next > first) break;
      // A word longer than a whole passage (it cannot be: long words are one piece) is cut.
      ids.push(...word.slice(0, maxPieces - (ids.length - 1)));
    }
    ids.push(tokenizer.sep);
    chunks.push({
      start: words[first]?.start ?? 0,
      end: words[next - 1]?.end ?? 0,
      ids,
    });
    if (next >= words.length) break;
    // Step back over whole words worth up to `overlap` pieces, always moving forward.
    let back = next;
    let repeated = 0;
    while (back - 1 > first) {
      const length = words[back - 1]?.ids.length ?? 0;
      if (repeated + length > overlap) break;
      repeated += length;
      back--;
    }
    first = back;
  }
  return chunks;
}

/** A search's words as the model reads them: one passage, cut at `MAX_PIECES`. */
function query(text: string, tokenizer: WordPiece): number[] {
  const ids = tokenizer.words(text).flatMap((word) => word.ids);
  return [tokenizer.cls, ...ids.slice(0, MAX_PIECES), tokenizer.sep];
}

export const Chunks = { of, query } as const;
