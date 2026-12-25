import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Access } from "./access";
import { ContentFusion, MEANING_FLOOR, type FusedHit } from "./content-fusion";
import type { ContentIndexReader } from "./content-index";
import type { ContentQuery, ContentSnippet } from "./content-query";
import type { ContentVectorsReader } from "./content-vectors";
import {
  SearchFailure,
  type ContentAnswer,
  type ContentRequest,
  type ContentResult,
  type Caller,
} from "./contracts/search";
import { io, runDrive } from "./drive-runtime";
import * as Search from "./implementation/search";
import { adaptSearchError } from "./search-service";

export type {
  ContentAnswer,
  ContentRequest,
  ContentEntry,
  ContentResult,
} from "./contracts/search";

/**
 * The content index's searches (content-index.ts): the web server runs them in its search
 * worker, through the index's read-only connection.
 */
export type ContentSearchService = {
  /** `caller` (a user id) is who asks, for taking callers in turn. */
  search: (request: ContentRequest, options: Caller) => Promise<ContentAnswer>;
  /** Each hit's snippet for `query`, or null for one no longer at its path. */
  snippets: (
    query: ContentQuery,
    hits: readonly FusedHit[],
  ) => Promise<(ContentSnippet | null)[]>;
};

const missing = new SearchFailure({
  code: "INTERNAL_SERVER_ERROR",
  message:
    "Searching inside files is not running in this server process. Restart Nimbus with `bun run start`; your files are unaffected.",
});
let provided: Search.Contents["Service"] = {
  search: () => missing,
  snippets: () => missing,
};

export const contentsLayer = Layer.sync(Search.Contents, () => provided);

export const provideContentIndex = (service: Search.Contents["Service"]) => {
  provided = service;
};

export const provideContentSearch = (service: ContentSearchService) =>
  provideContentIndex({
    search: (request, options) =>
      io("search file contents", () => service.search(request, options)),
    snippets: (query, hits) =>
      io("load matching passages", () => service.snippets(query, hits)),
  });

export const searchContent = (
  access: Access,
  root: string,
  typed: string,
  page: { limit: number; offset: number },
  signal?: AbortSignal,
): Promise<ContentResult> =>
  runDrive(
    Search.content(access, root, typed, page, signal).pipe(
      Effect.provide(contentsLayer),
      adaptSearchError,
    ),
  );

/** Passages compared with a search's vector: enough for some fifty files in most drives. */
const PASSAGES = 100;
/** More when those passages are from too few files (long files have many each). */
const MORE_PASSAGES = 400;
const FEW_FILES = 25;

/** The vector store and a search's vector, for finding files by meaning as well as words. */
export type Meaning = { vectors: ContentVectorsReader; vector: Float32Array };

/**
 * How a connection to the index answers a request and its snippets, or nothing at all while
 * the indexer has not created the index yet. Shared by the search worker and tests.
 *
 * With `meaning`, files with any of the words (ranked by BM25) and files with passages near the
 * search's vector are fused (content-fusion.ts). Enough of the words' ranking is read that the
 * page is exact: a file below `offset + limit` plus the files found by meaning cannot rank on
 * the page. `total` counts files with any of the words, and those found by meaning alone.
 * Without it (no vectors, or no vector in time), files must have every word, as before. So they
 * must on the later pages of a search whose first page was ranked that way, or files would
 * repeat or never be listed.
 */
export const ContentSearch = {
  answer(
    reader: ContentIndexReader | null,
    request: ContentRequest,
    meaning: Meaning | null = null,
  ): ContentAnswer {
    if (reader === null)
      return { hits: [], total: 0, complete: false, ranking: "words" };
    const { query, filter, limit, offset } = request;
    const complete = reader.crawled();
    if (meaning === null || request.ranking === "words") {
      const found = reader.search(query, filter, limit, offset);
      return {
        hits: found.hits.map((hit) => ({ ...hit, match: { type: "words" } })),
        total: found.total,
        complete,
        ranking: "words",
      };
    }
    let passages = meaning.vectors.nearest(meaning.vector, filter, PASSAGES);
    let near = ContentFusion.nearestPerFile(passages);
    // Only when the last passage read is still near enough: more could be too.
    if (
      passages.length === PASSAGES &&
      (passages.at(-1)?.similarity ?? 0) >= MEANING_FLOOR &&
      near.length < FEW_FILES
    ) {
      passages = meaning.vectors.nearest(meaning.vector, filter, MORE_PASSAGES);
      near = ContentFusion.nearestPerFile(passages);
    }
    const words = reader.search(
      query,
      filter,
      offset + limit + near.length,
      0,
      "any",
    );
    const listed = new Set(words.hits.map((hit) => hit.id));
    // Files found by meaning whose words rank too low to be read here have them all the same.
    const lower = reader.matching(
      query,
      near.filter((file) => !listed.has(file.id)).map((file) => file.id),
    );
    const fused = ContentFusion.rank(words.hits, near).map((hit): FusedHit =>
      hit.match.type === "meaning" && lower.has(hit.id)
        ? { ...hit, match: { type: "both", passage: hit.match.passage } }
        : hit,
    );
    const meaningOnly = near.filter(
      (file) => !listed.has(file.id) && !lower.has(file.id),
    ).length;
    return {
      hits: fused.slice(offset, offset + limit),
      total: words.total + meaningOnly,
      complete,
      ranking: "fused",
    };
  },
  /**
   * Each hit's snippet: around its words, or from the passage that matched its meaning, with
   * the words marked where they are in it; a passage without them shows its opening words. A
   * file found by both shows its words if its passage has none of them.
   */
  snippets(
    reader: ContentIndexReader | null,
    query: ContentQuery,
    hits: readonly FusedHit[],
  ): (ContentSnippet | null)[] {
    return hits.map((hit) => {
      if (reader === null) return null;
      if (hit.match.type === "words")
        return reader.snippet(hit.id, hit.path, query);
      const passage = reader.snippet(
        hit.id,
        hit.path,
        query,
        hit.match.passage,
      );
      return hit.match.type === "both" && passage?.ranges.length === 0
        ? reader.snippet(hit.id, hit.path, query)
        : passage;
    });
  },
} as const;
