import type { Block } from "./outline";

/**
 * An RTF document's paragraphs and PNG or JPEG pictures, in order, without formatting. Groups
 * that hold no body text (font and colour tables, document information, headers and footers,
 * field instructions, embedded objects and `{\*...}` destinations) are skipped.
 */
export type RtfRead =
  | {
      type: "ready";
      blocks: Block[];
      images: Record<string, { mime: string; bytes: Uint8Array }>;
      /** Whether reading stopped at the block limit, with more of the document after it. */
      more: boolean;
    }
  | { type: "too-large" }
  | { type: "damaged" };

const MAX_DEPTH = 256;

const skipped = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "listtable",
  "listoverridetable",
  "rsidtbl",
  "generator",
  "xmlnstbl",
  "themedata",
  "colorschememapping",
  "datastore",
  "latentstyles",
  "filetbl",
  "revtbl",
  "header",
  "headerl",
  "headerr",
  "headerf",
  "footer",
  "footerl",
  "footerr",
  "footerf",
  "fldinst",
  "object",
  "nonshppict",
  "footnote",
]);

/** Control words that stand for one character. */
const characters = new Map([
  ["lquote", "\u2018"],
  ["rquote", "\u2019"],
  ["ldblquote", "\u201c"],
  ["rdblquote", "\u201d"],
  ["endash", "\u2013"],
  ["emdash", "\u2014"],
  ["bullet", "\u2022"],
]);

type State = {
  skip: boolean;
  /** Characters to skip after a `\u` character: its fallback in the code page. */
  uc: number;
  picture: { mime: string | null; hex: string[] } | null;
};

const windows1252 = new TextDecoder("windows-1252");

/** Decoders for the single-byte code pages `\ansicpg` names; others read as Windows-1252. */
const codePages = new Map([
  ...[874, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258].map(
    (page) => [page, new TextDecoder(`windows-${page}`)] as const,
  ),
  [10_000, new TextDecoder("macintosh")] as const,
]);

function hexBytes(hex: string) {
  const digits = hex.replace(/[^0-9a-f]/gi, "");
  const bytes = new Uint8Array(Math.floor(digits.length / 2));
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(digits.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

/**
 * Reads `bytes` up to `limit` blocks: past it, reading stops, so a document of many small
 * pictures or paragraphs costs no more than the blocks shown.
 */
function read(bytes: Uint8Array, limit = Number.POSITIVE_INFINITY): RtfRead {
  const text = windows1252.decode(bytes);
  if (!text.startsWith("{\\rtf")) return { type: "damaged" };
  const blocks: Block[] = [];
  const images: Record<string, { mime: string; bytes: Uint8Array }> = {};
  let pictures = 0;
  let more = false;
  const add = (block: Block) => {
    if (blocks.length < limit) blocks.push(block);
    else more = true;
  };
  const stack: State[] = [];
  let state: State = { skip: false, uc: 1, picture: null };
  let paragraph = "";
  let skipFallback = 0;
  let codePage = windows1252;
  const flush = () => {
    const trimmed = paragraph.replace(/[ \t]+\n/g, "\n").trim();
    if (trimmed !== "") add({ type: "paragraph", text: trimmed });
    paragraph = "";
  };
  const emit = (value: string) => {
    if (skipFallback > 0) {
      skipFallback -= 1;
      return;
    }
    if (!state.skip) paragraph += value;
  };
  let index = 0;
  while (index < text.length && !more) {
    const char = text.charAt(index);
    if (char === "{") {
      stack.push(state);
      if (stack.length > MAX_DEPTH) return { type: "too-large" };
      state = { ...state, picture: null };
      if (text.startsWith("\\*", index + 1)) state.skip = true;
      index += 1;
    } else if (char === "}") {
      const picture = state.picture;
      if (picture !== null && picture.mime !== null) {
        flush();
        if (blocks.length < limit) {
          pictures += 1;
          const path = `picture-${pictures}`;
          images[path] = {
            mime: picture.mime,
            bytes: hexBytes(picture.hex.join("")),
          };
          blocks.push({ type: "image", path });
        } else more = true;
      }
      const previous = stack.pop();
      if (previous === undefined) break;
      state = previous;
      index += 1;
    } else if (char === "\\") {
      const next = text.charAt(index + 1);
      if (next === "'") {
        emit(codePage.decode(hexBytes(text.slice(index + 2, index + 4))));
        index += 4;
      } else if (/[a-z]/i.test(next)) {
        const match = /^([a-z]+)(-?\d+)? ?/i.exec(
          text.slice(index + 1, index + 40),
        );
        if (match === null) return { type: "damaged" };
        const [whole, word = "", parameter] = match;
        index += 1 + whole.length;
        if (skipped.has(word)) state.skip = true;
        else if (word === "pict") state.picture = { mime: null, hex: [] };
        else if (word === "pngblip" && state.picture)
          state.picture.mime = "image/png";
        else if (word === "jpegblip" && state.picture)
          state.picture.mime = "image/jpeg";
        else if (word === "uc" && parameter !== undefined)
          state.uc = Number(parameter);
        else if (word === "u" && parameter !== undefined) {
          const code = Number(parameter);
          emit(String.fromCharCode(code < 0 ? code + 65_536 : code));
          skipFallback = state.uc;
        } else if (state.skip || state.picture !== null) continue;
        else if (word === "par" || word === "sect" || word === "page") flush();
        else if (word === "line") emit("\n");
        else if (word === "tab") emit("\t");
        else if (word === "cell") emit("\t");
        else if (word === "row") flush();
        else if (word === "ansicpg")
          codePage = codePages.get(Number(parameter)) ?? windows1252;
        else {
          const character = characters.get(word);
          if (character !== undefined) emit(character);
        }
      } else {
        // Control symbols: escaped braces and backslash, non-breaking space and hyphens.
        if (next === "{" || next === "}" || next === "\\") emit(next);
        else if (next === "~") emit(" ");
        else if (next === "_") emit("-");
        // Before a line break, a backslash ends the paragraph as \par does.
        else if (
          (next === "\r" || next === "\n") &&
          !state.skip &&
          state.picture === null
        )
          flush();
        index += 2;
      }
    } else if (state.picture !== null) {
      // A picture's data runs to the next group or control word, taken whole.
      let end = index + 1;
      while (end < text.length && !"{}\\".includes(text.charAt(end))) end += 1;
      state.picture.hex.push(text.slice(index, end));
      index = end;
    } else {
      if (char !== "\r" && char !== "\n") emit(char);
      index += 1;
    }
  }
  flush();
  return { type: "ready", blocks, images, more };
}

export const Rtf = { read } as const;
