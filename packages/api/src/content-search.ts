import { TRPCError } from "@trpc/server";
import type { Access } from "./access";
import type {
  ContentFilter,
  ContentHit,
  ContentIndexReader,
} from "./content-index";
import { ContentQuery, type ContentSnippet } from "./content-query";
import { entryAt, type FileEntry } from "./file-browser";
import { isApiError } from "./safe-path";

/** A search for words inside files, as the index answers it. */
export type ContentRequest = {
  query: ContentQuery;
  filter: ContentFilter;
  limit: number;
  offset: number;
};

export type ContentAnswer = {
  hits: ContentHit[];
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
    hits: readonly ContentHit[],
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
 * Files inside `root` whose text has the words of `typed`, for one caller. The index limits
 * matches to the caller's grants before it ranks, counts or pages them; every hit is then
 * checked again and stated from disk, and only the hits that pass get a snippet, so a stale
 * index can never show a word of a file the caller cannot read.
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

/**
 * How a connection to the index answers a request and its snippets, or nothing at all while
 * the indexer has not created the index yet. Shared by the search worker and tests.
 */
export const ContentSearch = {
  answer(
    reader: ContentIndexReader | null,
    request: ContentRequest,
  ): ContentAnswer {
    if (reader === null) return { hits: [], total: 0, complete: false };
    return {
      ...reader.search(
        request.query,
        request.filter,
        request.limit,
        request.offset,
      ),
      complete: reader.crawled(),
    };
  },
  snippets(
    reader: ContentIndexReader | null,
    query: ContentQuery,
    hits: readonly ContentHit[],
  ): (ContentSnippet | null)[] {
    return hits.map((hit) =>
      reader === null ? null : reader.snippet(hit.id, hit.path, query),
    );
  },
} as const;
