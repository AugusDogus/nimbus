import type { HighlightRanges } from "./search-highlight";

/**
 * How a search for words inside files is read and shown: the typed words as the content index
 * (content-index.ts) matches them, and the line of a file's text shown under its name, with the
 * matching words marked.
 *
 * The index splits text into words as SQLite's unicode61 tokenizer does (letters, digits and
 * private-use characters; everything else separates words) and matches them without case or
 * accents. Every typed word must be in a file. The last one also matches words it begins, so
 * results come while a word is still being typed, once it has `PREFIX_FROM` characters: a
 * shorter beginning would match too many words to be worth it.
 */
export type ContentQuery = {
  /** Folded words, at most `MAX_WORDS`, in typed order without repeats. */
  words: string[];
  /** Whether the last word also matches longer words it begins. */
  prefix: boolean;
};

/** A line of a file's text around its best match, with each matching word's range. */
export type ContentSnippet = { text: string; ranges: HighlightRanges };

/** Words of a query used; more add little and each costs a lookup. */
export const MAX_WORDS = 8;
const PREFIX_FROM = 3;
/** Characters of text a snippet shows, and how many of them come before its first match. */
const SNIPPET_LENGTH = 200;
const LEAD = 40;

const wordPattern = () => /[\p{L}\p{N}\p{Co}\p{M}]+/gu;

/** Lowercase, without accents: how the index compares words. */
function fold(word: string) {
  const lower = word.toLowerCase();
  return /^[\u0000-\u007f]*$/.test(lower)
    ? lower
    : lower.normalize("NFKD").replace(/\p{M}/gu, "");
}

/** The words of `typed`, or null when it has none the index could match. */
function parse(typed: string): ContentQuery | null {
  const words: string[] = [];
  for (const match of typed.matchAll(wordPattern())) {
    const word = fold(match[0]);
    if (word !== "" && !words.includes(word)) words.push(word);
  }
  if (words.length === 0) return null;
  const kept = words.slice(0, MAX_WORDS);
  const last = kept[kept.length - 1] ?? "";
  // A query cut at MAX_WORDS no longer ends with the word being typed.
  const typing = words.length <= MAX_WORDS && !/[\s\p{P}]$/u.test(typed);
  return { words: kept, prefix: typing && last.length >= PREFIX_FROM };
}

/** Each word in FTS5's syntax: quoted, so nothing typed is read as an operator. */
const terms = (query: ContentQuery) =>
  query.words.map((word, index) => {
    const quoted = `"${word.replaceAll('"', '""')}"`;
    return query.prefix && index === query.words.length - 1
      ? `${quoted}*`
      : quoted;
  });

/** The query in FTS5's syntax, all of its words required. */
function match(query: ContentQuery) {
  return terms(query).join(" ");
}

/**
 * The query in FTS5's syntax with any of its words enough, for ranking files by words beside
 * their meaning (content-fusion.ts): BM25 weighs each word by how rare it is, so a file with
 * the telling words ranks first even without the others. Words in `common` (in most files, so
 * telling nothing) are left out, unless every word is one; a word being typed never is.
 */
function matchAny(
  query: ContentQuery,
  common: ReadonlySet<string> = new Set(),
) {
  const all = terms(query);
  const telling = all.filter(
    (_, index) =>
      !common.has(query.words[index] ?? "") ||
      (query.prefix && index === all.length - 1),
  );
  return (telling.length > 0 ? telling : all).join(" OR ");
}

/** Whether a folded word of the text matches word `index` of the query. */
const matches = (query: ContentQuery, folded: string, index: number) => {
  const word = query.words[index] ?? "";
  return (
    folded === word ||
    (query.prefix &&
      index === query.words.length - 1 &&
      folded.startsWith(word))
  );
};

/**
 * The part of `text` to show for `query`: about `SNIPPET_LENGTH` characters starting a little
 * before the first place where the most of its words appear close together, cut at word
 * boundaries, with "…" where it was cut and each match's range. A text where no word matches
 * (the index and this disagree on an unusual character) shows its beginning, unmarked.
 */
function snippet(text: string, query: ContentQuery): ContentSnippet {
  const found: { start: number; end: number; word: number }[] = [];
  let best: { at: number; words: number } | null = null;
  for (const token of text.matchAll(wordPattern())) {
    const folded = fold(token[0]);
    const word = query.words.findIndex((_, index) =>
      matches(query, folded, index),
    );
    if (word < 0) continue;
    const start = token.index;
    found.push({ start, end: start + token[0].length, word });
    // Distinct words within one snippet's reach of the first match in it.
    const near = new Set(
      found
        .filter((each) => each.start >= start - (SNIPPET_LENGTH - LEAD))
        .map((each) => each.word),
    );
    const first = found.find(
      (each) => each.start >= start - (SNIPPET_LENGTH - LEAD),
    );
    if (first && (best === null || near.size > best.words))
      best = { at: first.start, words: near.size };
    if (best?.words === query.words.length) break;
    // Only nearby matches can join a window; older ones are dropped as the text goes on.
    if (found.length > 64) found.splice(0, found.length - 64);
  }
  let from = best === null ? 0 : Math.max(0, best.at - LEAD);
  if (from > 0) {
    const space = text.slice(from, best?.at).search(/\s/);
    if (space >= 0) from += space + 1;
  }
  let to = Math.min(text.length, from + SNIPPET_LENGTH);
  if (to < text.length) {
    const space = text.slice(from, to).search(/\s\S*$/);
    if (space > LEAD) to = from + space;
  }
  const shown = text.slice(from, to).replace(/\s+/g, " ").trim();
  const lead = from > 0 ? "…" : "";
  const ranges: HighlightRanges = [];
  if (best !== null)
    for (const token of shown.matchAll(wordPattern())) {
      const folded = fold(token[0]);
      if (query.words.some((_, index) => matches(query, folded, index)))
        ranges.push([
          lead.length + token.index,
          lead.length + token.index + token[0].length,
        ]);
    }
  return {
    text: `${lead}${shown}${to < text.length ? "…" : ""}`,
    ranges,
  };
}

export const ContentQuery = { parse, match, matchAny, snippet } as const;
