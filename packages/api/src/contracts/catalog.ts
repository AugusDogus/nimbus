import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MAX_SEALED_CURSOR } from "../search-cursor";
import { ContentRanking } from "./search";

const query = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const path = Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("")));
const limit = (maximum: number, fallback: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum })).pipe(
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export const Search = Schema.Struct({
  query,
  path,
  limit: limit(200, 50),
  depth: Schema.Literals(["instant", "full"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("full")),
  ),
  cursor: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_SEALED_CURSOR)),
  ),
});
export type Search = typeof Search.Type;

export const Text = Schema.Struct({
  /** Whitespace at the end of the query distinguishes a word from a prefix. */
  query: Schema.String.check(
    Schema.isMaxLength(200),
    Schema.makeFilter(
      (value) => value.trim() !== "" || "Type something to search.",
    ),
  ),
  path,
  limit: limit(100, 50),
  offset: Schema.Natural.check(Schema.isLessThanOrEqualTo(10_000)).pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** The first page's ranking, sent with later pages so they continue it. */
  ranking: Schema.optional(ContentRanking),
});
export type Text = typeof Text.Type;

export const Destinations = Schema.Struct({ query, limit: limit(50, 30) });
export type Destinations = typeof Destinations.Type;

export const Bookmark = Schema.Struct({
  path: Schema.String,
  starred: Schema.optional(Schema.Boolean),
});
export type Bookmark = typeof Bookmark.Type;

export const search = Schema.toStandardSchemaV1(Search);
export const text = Schema.toStandardSchemaV1(Text);
export const destinations = Schema.toStandardSchemaV1(Destinations);
export const bookmark = Schema.toStandardSchemaV1(Bookmark);
