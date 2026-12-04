import { TRPCError } from "@trpc/server";
import type { Access } from "./access";
import { ContentFusion, MEANING_FLOOR, type FusedHit } from "./content-fusion";
import type { ContentFilter, ContentIndexReader } from "./content-index";
import { ContentQuery, type ContentSnippet } from "./content-query";
import type { ContentVectorsReader } from "./content-vectors";
import { entryAt, type FileEntry } from "./file-browser";
import { isApiError } from "./safe-path";

/** A search inside files, as the index answers it. */
export type ContentRequest = {
  query: ContentQuery;
  /** The words as typed, for their meaning. */
  text: string;
  filter: ContentFilter;
  limit: number;
  offset: number;
};

export type ContentAnswer = {
  hits: FusedHit[];
  /** Matches inside the filter, on this page and every other. */
  total: number;
  /** False until the first crawl has read every file. */
  complete: boolean;
};

/**
 * The content index's searches (content-index.ts): the web server runs them in its search
 * worker, through the index's read-only connection.
 */
export type ContentSearchService = {
  /** `caller` (a user id) is who asks, for taking callers in turn. */
  search: (
    request: ContentRequest,
    options: { caller: string; signal?: AbortSignal },
  ) => Promise<ContentAnswer>;
  /** Each hit's snippet for `query`, or null for one no longer at its path. */
  snippets: (
    query: ContentQuery,
    hits: readonly FusedHit[],
  ) => Promise<(ContentSnippet | null)[]>;
};

let provided: ContentSearchService | null = null;

/** Provided by the web server's search worker bridge, or by tests. */
export const provideContentSearch = (service: ContentSearchService) => {
  provided = service;
};

/** A file found by its words, with the line of its text that matched. */
export type ContentEntry = FileEntry & { snippet: ContentSnippet };

export type ContentResult = {
  entries: ContentEntry[];
  total: number;
  /** More matches follow this page. */
  more: boolean;
  complete: boolean;
};

const nothing: ContentResult = {
  entries: [],
  total: 0,
  more: false,
  complete: true,
};

/** Why a hit could not be stated from disk: gone, refused by Nimbus, or a filesystem error. */
const unstatable = (error: unknown) =>
  isApiError(error, "NOT_FOUND") ||
  isApiError(error, "BAD_REQUEST") ||
  isApiError(error, "FORBIDDEN") ||
  (error instanceof Error && "syscall" in error);

/**
 * Files inside `root` whose text has the words of `typed`, or means what it says, for one
 * caller. The indexes limit matches to the caller's grants before they rank, count or page them;
 * every hit is then checked again and stated from disk, and only the hits that pass get a
 * snippet, so a stale index can never show a word of a file the caller cannot read.
 */
export async function searchContent(
  access: Access,
  root: string,
  typed: string,
  page: { limit: number; offset: number },
  signal?: AbortSignal,
): Promise<ContentResult> {
  const query = ContentQuery.parse(typed);
  if (query === null) return nothing;
  const service = provided;
  if (!service)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message:
        "Searching inside files is not running in this server process. Restart Nimbus with `bun run start`; your files are unaffected.",
    });
  const answer = await service.search(
    {
      query,
      text: typed,
      filter: {
        root,
        scope: access.isAdmin
          ? { type: "all" }
          : { type: "grants", paths: access.grants.map((grant) => grant.path) },
      },
      limit: page.limit,
      offset: page.offset,
    },
    { caller: access.user.id, signal },
  );
  const checked = await Promise.all(
    answer.hits.map(async (hit) => {
      if (!access.can(hit.path, "read")) return null;
      try {
        const entry = await entryAt(hit.path);
        return entry.type === "file" ? { hit, entry } : null;
      } catch (error) {
        // Removed or changed since it was indexed (the indexer will catch up): one hit only.
        if (unstatable(error)) return null;
        throw error;
      }
    }),
  );
  const kept = checked.filter((each) => each !== null);
  const snippets = await service.snippets(
    query,
    kept.map((each) => each.hit),
  );
  const entries: ContentEntry[] = [];
  kept.forEach(({ entry }, index) => {
    const snippet = snippets[index];
    if (snippet)
      entries.push({
        name: entry.name,
        path: entry.path,
        type: entry.type,
        mtime: entry.mtime,
        size: entry.size,
        snippet,
      });
  });
  return {
    entries,
    total: answer.total,
    more: page.offset + answer.hits.length < answer.total,
    complete: answer.complete,
  };
}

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
 * Without it (no vectors, or no vector in time), files must have every word, as before.
 */
export const ContentSearch = {
  answer(
    reader: ContentIndexReader | null,
    request: ContentRequest,
    meaning: Meaning | null = null,
  ): ContentAnswer {
    if (reader === null) return { hits: [], total: 0, complete: false };
    const { query, filter, limit, offset } = request;
    const complete = reader.crawled();
    if (meaning === null) {
      const found = reader.search(query, filter, limit, offset);
      return {
        hits: found.hits.map((hit) => ({ ...hit, match: { type: "words" } })),
        total: found.total,
        complete,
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
