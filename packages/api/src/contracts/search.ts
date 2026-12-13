import * as Schema from "effect/Schema";
import type { FusedHit } from "../content-fusion";
import type { ContentFilter } from "../content-index";
import type { ContentQuery, ContentSnippet } from "../content-query";
import type { SearchHighlight } from "../search-highlight";
import type {
  HistoryEntry,
  SearchDepth,
  SearchMatch,
  SearchResult,
} from "../search-index";
import type { FileEntry } from "./drive";

export class SearchFailure extends Schema.TaggedError<SearchFailure>()(
  "SearchFailure",
  {
    code: Schema.Literals([
      "CLIENT_CLOSED_REQUEST",
      "TOO_MANY_REQUESTS",
      "TIMEOUT",
      "SERVICE_UNAVAILABLE",
      "INTERNAL_SERVER_ERROR",
    ]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export type Caller = { caller: string; signal?: AbortSignal };

export type SearchAnswer = SearchResult & {
  /** False while the first crawl after startup is still running. */
  complete: boolean;
};

export type SearchOptions = {
  depth?: SearchDepth;
  cursor?: string;
  history?: readonly HistoryEntry[];
  signal?: AbortSignal;
  /**
   * `destinations` finds only folders the caller can write to, such as for a move. The index
   * filters both before it limits the results, so a page is never short of them.
   */
  find?: "entries" | "destinations";
};

/** A search result as callers see it: the entry, which layer found it, and where it matched. */
export type SearchEntry = FileEntry & {
  match: SearchMatch;
  highlight: SearchHighlight;
};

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

/** A file found by its words, with the line of its text that matched. */
export type ContentEntry = FileEntry & { snippet: ContentSnippet };

export type ContentResult = {
  entries: ContentEntry[];
  total: number;
  /** More matches follow this page. */
  more: boolean;
  complete: boolean;
};
