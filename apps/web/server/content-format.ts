import type { TextFormat } from "@nimbus/documents/document-text";
import type { SheetFormat } from "@nimbus/documents/sheet-text";
import { FileKind } from "@/lib/file-kind";

/**
 * Which files have words to index, and how each is read (content-extractors.ts). Formats read
 * by a parser in a bounded process each have a size cap, measured: past it a file costs more
 * memory or time than its words are worth, and it is stored as too large.
 */
export type ContentFormat =
  /** Office documents, slides and RTF, read in the extraction process. */
  | { reader: "document"; format: Exclude<TextFormat, "plain" | "subtitles"> }
  /** Spreadsheets, read by SheetJS in the extraction process. */
  | { reader: "sheet"; format: SheetFormat }
  | { reader: "pdf" }
  /** Text read in the indexer itself: its first `TEXT_READ_BYTES` bytes, decoded. */
  | { reader: "text"; format: "plain" | "subtitles" }
  /** No extension that says: text if its first bytes look like text. */
  | { reader: "sniff" };

/**
 * Bumped when a reader improves, so files it read before are read again, gradually, by the
 * next crawl. Failures are retried then too.
 */
export const EXTRACTOR_VERSION = 1;

/** The most of a text file that is read. */
export const TEXT_READ_BYTES = 1024 * 1024;

const MB = 1024 * 1024;

/** Largest file of each reader that is read at all. */
export const SIZE_CAPS: Record<ContentFormat["reader"], number> = {
  pdf: 200 * MB,
  document: 50 * MB,
  // SheetJS holds 13 to 30 times a workbook's size in memory.
  sheet: 20 * MB,
  text: Number.POSITIVE_INFINITY,
  sniff: Number.POSITIVE_INFINITY,
};

const subtitles = new Set(["srt", "vtt", "ass", "ssa"]);

/** How the file named `name` is read for its words, or null when it has none to index. */
function of(name: string): ContentFormat | null {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (subtitles.has(extension)) return { reader: "text", format: "subtitles" };
  const kind = FileKind.of(name);
  switch (kind.type) {
    case "pdf":
      return { reader: "pdf" };
    case "office":
      switch (kind.format) {
        case "xlsx":
        case "xlsm":
        case "xls":
        case "ods":
          return { reader: "sheet", format: kind.format };
        default:
          return { reader: "document", format: kind.format };
      }
    case "markdown":
    case "table":
    case "code":
    case "text":
    case "dos-text":
      return { reader: "text", format: "plain" };
    case "unknown":
      return { reader: "sniff" };
    case "image":
    case "video":
    case "audio":
    case "font":
    case "book":
    case "archive":
    case "binary":
    case "database":
    case "unplayable":
    case "other":
      return null;
  }
}

/** Whether files of both formats are read the same way, so text read as one stands for the other. */
const same = (a: ContentFormat | null, b: ContentFormat | null) =>
  a?.reader === b?.reader &&
  (a && "format" in a ? a.format : null) ===
    (b && "format" in b ? b.format : null);

/**
 * Order of the first crawl: text first, then office documents, spreadsheets and PDFs, so most
 * files become searchable early and the slow ones come last; smaller first within each.
 */
export const READER_ORDER: Record<ContentFormat["reader"], number> = {
  text: 0,
  sniff: 1,
  document: 2,
  sheet: 3,
  pdf: 4,
};

export const ContentFormat = { of, same } as const;
