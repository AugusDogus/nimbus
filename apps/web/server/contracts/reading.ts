import * as Schema from "effect/Schema";

/** Where a reader is in one version of a book, saved for the next device to open it. */
export const ReadingUpdate = Schema.Struct({
  path: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The page's EPUB CFI, which the reader goes back to: `epubcfi(/…)`, on one line. */
  location: Schema.String.check(
    Schema.isMaxLength(4096),
    Schema.isPattern(/^epubcfi\(\/\d[^\p{Cc}]*\)$/u),
  ),
  /** How far through the book, from 0 to 1, for the cover's "N% read". */
  fraction: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  /** The chapter's title as the contents name it, if any. */
  chapter: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});
export type ReadingUpdate = typeof ReadingUpdate.Type;
export const saveReadingInput = Schema.toStandardSchemaV1(ReadingUpdate);
