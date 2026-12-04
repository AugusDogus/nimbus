/**
 * BERT's uncased WordPiece tokenizer, as the embedding model (all-MiniLM-L6-v2) was trained with
 * it and as Hugging Face's `tokenizers` runs it: control characters dropped, accents stripped
 * and letters lowercased, text split at white space, at each punctuation character and around
 * each CJK ideograph, then each word cut into the longest pieces the vocabulary holds.
 *
 * Words keep where they are in the original text, so passages cut by pieces (content-chunks.ts)
 * are spans of the text the content index stores, from which their snippets are cut.
 */

/** A word of the text, `start` to `end` in its UTF-16 units, and its pieces' ids. */
export type Word = { start: number; end: number; ids: number[] };

export type WordPiece = {
  /** The words of `text`, in order. */
  words: (text: string) => Word[];
  /**
   * Whether more than half the words of `text` (punctuation aside) are whole words of the
   * vocabulary. The model knows little of a search for codes, hashes or names it never saw, cut
   * into pieces: its vector would find files that say nothing of it.
   */
  familiar: (text: string) => boolean;
  cls: number;
  sep: number;
  pad: number;
};

/** Longer words are one unknown piece, as upstream's `max_input_chars_per_word`. */
const MAX_WORD_CHARS = 100;
/** Words remembered with their pieces: text repeats them. */
const CACHE_WORDS = 50_000;

const control = /\p{C}/u;
const whitespace = /[\t\n\r\s]/u;
const punctuation = /[!-/:-@[-`{-~]|\p{P}/u;
const mark = /\p{Mn}/gu;

/** CJK ideographs, each a word of its own: the ranges BERT's tokenizer pads with spaces. */
function cjk(code: number) {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2b73f) ||
    (code >= 0x2b740 && code <= 0x2b81f) ||
    (code >= 0x2b820 && code <= 0x2ceaf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x2f800 && code <= 0x2fa1f)
  );
}

/**
 * Accents stripped (canonical decomposition, without its nonspacing marks), then each character
 * lowercased on its own, as upstream does: no final sigma, unlike `toLowerCase` on a string.
 */
function fold(word: string) {
  let folded = "";
  for (const char of word.normalize("NFD").replace(mark, ""))
    folded += char.toLowerCase();
  return folded;
}

/** The tokenizer of the vocabulary in `vocab` (vocab.txt: one piece per line, its id the line's). */
function fromVocab(vocab: string): WordPiece {
  const ids = new Map<string, number>();
  vocab.split("\n").forEach((line, index) => {
    const piece = line.replace(/\r$/, "");
    if (piece !== "" && !ids.has(piece)) ids.set(piece, index);
  });
  const special = (piece: string) => {
    const id = ids.get(piece);
    if (id === undefined)
      throw new Error(
        `The tokenizer's vocabulary has no ${piece} piece, so it is not a BERT vocabulary. Run scripts/semantic-assets.sh again to fetch the pinned one.`,
      );
    return id;
  };
  const unknown = special("[UNK]");
  const cache = new Map<string, number[]>();

  function pieces(word: string): number[] {
    const cached = cache.get(word);
    if (cached) return cached;
    let found: number[] = [];
    if ([...word].length > MAX_WORD_CHARS) found = [unknown];
    else
      for (let start = 0; start < word.length;) {
        let end = word.length;
        let id: number | undefined;
        for (; end > start; end--) {
          id = ids.get(
            start > 0 ? `##${word.slice(start, end)}` : word.slice(start, end),
          );
          if (id !== undefined) break;
        }
        if (id === undefined) {
          found = [unknown];
          break;
        }
        found.push(id);
        start = end;
      }
    if (cache.size >= CACHE_WORDS) cache.clear();
    cache.set(word, found);
    return found;
  }

  function words(text: string): Word[] {
    const found: Word[] = [];
    let start = -1;
    let end = -1;
    let word = "";
    const flush = () => {
      if (start >= 0) {
        const folded = fold(word);
        if (folded !== "") found.push({ start, end, ids: pieces(folded) });
      }
      start = -1;
      word = "";
    };
    for (let at = 0; at < text.length;) {
      const code = text.codePointAt(at) ?? 0;
      const char = String.fromCodePoint(code);
      const next = at + char.length;
      // Dropped as upstream drops them, joining what is either side.
      const dropped =
        code === 0 ||
        code === 0xfffd ||
        (char !== "\t" && char !== "\n" && char !== "\r" && control.test(char));
      if (dropped) {
        at = next;
        continue;
      }
      if (whitespace.test(char)) flush();
      else if (punctuation.test(char) || cjk(code)) {
        flush();
        start = at;
        end = next;
        word = char;
        flush();
      } else {
        if (start < 0) start = at;
        end = next;
        word += char;
      }
      at = next;
    }
    flush();
    return found;
  }

  function familiar(text: string) {
    let counted = 0;
    let known = 0;
    for (const word of words(text)) {
      if (!/[\p{L}\p{N}]/u.test(text.slice(word.start, word.end))) continue;
      counted++;
      if (word.ids.length === 1 && word.ids[0] !== unknown) known++;
    }
    return known * 2 > counted;
  }

  return {
    words,
    familiar,
    cls: special("[CLS]"),
    sep: special("[SEP]"),
    pad: special("[PAD]"),
  };
}

export const WordPiece = { fromVocab } as const;
