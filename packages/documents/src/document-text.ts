import { OfficePackage } from "./office-package";
import { Outline, type OutlineFormat } from "./outline";
import { XmlTree, type XmlElement } from "./xml-tree";

/**
 * The words of a document, for finding it by what it says: its text in reading order, one
 * paragraph, slide line or cell row per line, without layout, pictures or field codes. Read from
 * the file's own bytes with the same bounded readers previews use.
 */
export type DocumentText =
  /** `partial` when the text was cut at the limit, or the reader stopped at its own. */
  | { type: "text"; text: string; partial: boolean }
  | { type: "too-large" }
  | { type: "encrypted" }
  | { type: "damaged" };

/** Formats read from a ZIP or compound-file package; plain text is `TextFormat` "plain". */
export type TextFormat = "docx" | OutlineFormat | "plain" | "subtitles";

/** Characters of text kept per document, by default. */
export const TEXT_LIMIT = 1_000_000;

/** Collects lines until `limit` characters, then says the rest was cut. */
function collector(limit: number) {
  const lines: string[] = [];
  let length = 0;
  let partial = false;
  return {
    /** Adds one line; false once the limit is reached, so a reader can stop. */
    add(line: string) {
      if (partial) return false;
      const text = line.replace(/[^\S\n]+/g, " ").trim();
      if (text === "") return true;
      const room = limit - length;
      if (text.length + 1 > room) {
        if (room > 1) lines.push(text.slice(0, room - 1));
        partial = true;
        return false;
      }
      lines.push(text);
      length += text.length + 1;
      return true;
    },
    done(cut = false): DocumentText {
      return { type: "text", text: lines.join("\n"), partial: partial || cut };
    },
  };
}

type Collector = ReturnType<typeof collector>;

/** A compound file: an encrypted Office 2007+ package, or a 97-2003 one under a new name. */
const isCompoundFile = (bytes: Uint8Array) =>
  bytes[0] === 0xd0 &&
  bytes[1] === 0xcf &&
  bytes[2] === 0x11 &&
  bytes[3] === 0xe0;

const decoder = new TextDecoder();

/** The text of a Word paragraph: its runs, tabs and breaks, without field codes or deletions. */
function wordRuns(node: XmlElement, out: string[]) {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    switch (child.name) {
      case "w:t":
        out.push(XmlTree.textOf(child));
        break;
      case "w:tab":
        out.push("\t");
        break;
      case "w:br":
      case "w:cr":
        out.push("\n");
        break;
      case "w:txbxContent":
        // A text box, whose paragraphs are inside the one it is anchored to.
        out.push("\n");
        wordRuns(child, out);
        break;
      case "w:p":
        wordRuns(child, out);
        out.push("\n");
        break;
      case "w:instrText":
      case "w:delText":
        break;
      default:
        wordRuns(child, out);
    }
  }
}

/** Word's main text, then its footnotes and endnotes, one paragraph per line. */
function docx(bytes: Uint8Array, lines: Collector): DocumentText {
  if (isCompoundFile(bytes)) return { type: "encrypted" };
  const unpacked = OfficePackage.read(bytes);
  if (unpacked.type !== "ready") return unpacked;
  const main = unpacked.files["word/document.xml"];
  if (main === undefined) return { type: "damaged" };
  for (const part of [
    main,
    unpacked.files["word/footnotes.xml"],
    unpacked.files["word/endnotes.xml"],
  ]) {
    if (part === undefined) continue;
    const read = XmlTree.read(decoder.decode(part));
    if (read.type !== "ready") {
      if (part === main) return read;
      continue;
    }
    for (const paragraph of XmlTree.findAll(read.root, "w:p")) {
      const runs: string[] = [];
      wordRuns(paragraph, runs);
      if (!lines.add(runs.join(""))) return lines.done();
    }
  }
  return lines.done();
}

/** Slides and text documents through their preview outline: titles, paragraphs and table rows. */
function outline(
  bytes: Uint8Array,
  format: OutlineFormat,
  lines: Collector,
): DocumentText {
  if (
    isCompoundFile(bytes) &&
    (format === "pptx" || format === "odt" || format === "odp")
  )
    return { type: "encrypted" };
  const read = Outline.read(bytes, format);
  if (read.type !== "ready") return read;
  for (const section of read.sections) {
    if (section.title !== null && !lines.add(section.title))
      return lines.done();
    for (const block of section.blocks) {
      const line =
        block.type === "table"
          ? block.rows.map((row) => row.join(" ")).join("\n")
          : block.type === "image"
            ? ""
            : block.text;
      if (!lines.add(line)) return lines.done();
    }
  }
  return lines.done(read.moreSections);
}

/** UTF-16 with a byte order mark, or UTF-8 with any invalid bytes replaced. */
function decodeText(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes);
  return decoder.decode(bytes);
}

const timing = /-->|^\d+$|^WEBVTT\b|^NOTE\b|^(?:STYLE|REGION)$/;

/**
 * What subtitles say: SubRip and WebVTT without cue numbers, timings or markup, and the
 * dialogue of SubStation Alpha without its fields or override codes.
 */
function subtitleLines(text: string, lines: Collector) {
  const substation = /^\[Script Info\]/m.test(text);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (substation) {
      if (!line.startsWith("Dialogue:")) continue;
      // Nine fields before the text, which may hold commas itself.
      const said = line
        .slice("Dialogue:".length)
        .split(",")
        .slice(9)
        .join(",")
        .replace(/\{[^}]*\}/g, "")
        .replace(/\\[Nn]/g, " ");
      if (!lines.add(said)) return;
      continue;
    }
    if (timing.test(line)) continue;
    if (!lines.add(line.replace(/<[^>]*>/g, ""))) return;
  }
}

/**
 * The text of a document in `format`, at most `limit` characters. Packages are unpacked within
 * the preview readers' limits; a file that is not what its format says is "damaged".
 */
function read(
  bytes: Uint8Array,
  format: TextFormat,
  limit = TEXT_LIMIT,
): DocumentText {
  const lines = collector(limit);
  switch (format) {
    case "docx":
      return docx(bytes, lines);
    case "plain": {
      const text = decodeText(bytes);
      if (text.length > limit)
        return { type: "text", text: text.slice(0, limit), partial: true };
      return { type: "text", text, partial: false };
    }
    case "subtitles":
      subtitleLines(decodeText(bytes), lines);
      return lines.done();
    default:
      return outline(bytes, format, lines);
  }
}

export const DocumentText = { read } as const;
