/**
 * A file or folder name split for shortening in the middle: the `head` gives way first, with an
 * ellipsis, while the `tail` always shows, so names that differ only near their end, such as
 * "Budget-v3.xlsx" and "Budget-v4.xlsx", stay told apart. Together they are the whole name.
 */
export type NameSplit = { readonly head: string; readonly tail: string };

/** How many characters the tail keeps: an extension and the characters before it. */
const TAIL = 12;
/** Characters kept before an extension too long for the usual tail. */
const BEFORE_EXTENSION = 4;
/** Longer "extensions" are words after a dot, as in "Notes v2.final draft", not extensions. */
const LONGEST_EXTENSION = 10;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Characters as a reader sees them, so an emoji or an accented letter is never cut apart. */
const charactersOf = (text: string) =>
  Array.from(graphemes.segment(text), (part) => part.segment);

/** The extension's length with its dot, or 0. A leading dot, as in ".env", starts a name. */
function extensionLength(characters: readonly string[]) {
  const dot = characters.lastIndexOf(".");
  if (dot <= 0) return 0;
  const length = characters.length - dot;
  const extension = characters.slice(dot + 1);
  return length > 1 &&
    extension.length <= LONGEST_EXTENSION &&
    !extension.some((character) => /\s/.test(character))
    ? length
    : 0;
}

/** Splits `name` so its last characters, its extension among them, are the tail. */
function of(name: string): NameSplit {
  const characters = charactersOf(name);
  const kept = Math.max(TAIL, extensionLength(characters) + BEFORE_EXTENSION);
  if (characters.length <= kept) return { head: "", tail: name };
  return {
    head: characters.slice(0, -kept).join(""),
    tail: characters.slice(-kept).join(""),
  };
}

export const NameSplit = { of } as const;
