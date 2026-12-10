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

const space = /\s/;

/**
 * Splits `name` so its last characters, its extension among them, are the tail. The tail starts
 * at a non-space, so a shortened name never shows a space right after its ellipsis.
 */
function of(name: string): NameSplit {
  const characters = charactersOf(name);
  const kept = Math.max(TAIL, extensionLength(characters) + BEFORE_EXTENSION);
  if (characters.length <= kept) return { head: "", tail: name };
  let at = characters.length - kept;
  while (at < characters.length - 1 && space.test(characters[at] ?? ""))
    at += 1;
  return {
    head: characters.slice(0, at).join(""),
    tail: characters.slice(at).join(""),
  };
}

/** Characters that steer where a line of a head breaks, and draw as nothing or as a space. */
const softHyphen = String.fromCodePoint(0xad);
const zeroWidthSpace = String.fromCodePoint(0x200b);
const wordJoiner = String.fromCodePoint(0x2060);
const noBreakSpace = String.fromCodePoint(0xa0);

/**
 * `text`, a run of a head that follows `before` (empty at the head's start), able to break
 * between any two characters and nowhere else: a soft hyphen goes before each character, and
 * `FileName` draws a soft hyphen where a line breaks as the ellipsis. Spaces become no-break
 * spaces, other spaces are followed by a word joiner, and no soft hyphen follows a space, so an
 * ellipsis never follows one. At the head's start, a zero-width space lets the whole head give
 * way and a soft hyphen lets it give way to the ellipsis alone.
 */
function breakable(text: string, before: string): string {
  let drawn = before ? "" : zeroWidthSpace + softHyphen;
  let afterSpace = !before || space.test(before.at(-1) ?? "");
  for (const character of charactersOf(text)) {
    if (!afterSpace) drawn += softHyphen;
    afterSpace = space.test(character);
    drawn +=
      character === " "
        ? noBreakSpace
        : afterSpace
          ? character + wordJoiner
          : character;
  }
  return drawn;
}

export const NameSplit = { of, breakable } as const;
