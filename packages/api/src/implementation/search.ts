import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { Access } from "../access";
import type { FusedHit } from "../content-fusion";
import { ContentQuery, type ContentSnippet } from "../content-query";
import type { DriveFailure, DriveRefusal, PathError } from "../contracts/drive";
import type {
  Caller,
  ContentAnswer,
  ContentEntry,
  ContentRanking,
  ContentRequest,
  SearchAnswer,
  SearchEntry,
  SearchFailure,
  SearchOptions,
} from "../contracts/search";
import { SearchCursor } from "../search-cursor";
import { SearchHighlight } from "../search-highlight";
import type { SearchRequest, SearchScope } from "../search-index";
import { check, entry } from "./drive";

type IndexFailure = SearchFailure | DriveFailure;
export class Names extends Context.Service<
  Names,
  {
    readonly search: (
      request: SearchRequest,
      caller: Caller,
    ) => Effect.Effect<SearchAnswer, IndexFailure>;
    readonly usage: Effect.Effect<number, IndexFailure>;
  }
>()("@nimbus/api/implementation/search/Names") {}

export class Contents extends Context.Service<
  Contents,
  {
    readonly search: (
      request: ContentRequest,
      caller: Caller,
    ) => Effect.Effect<ContentAnswer, IndexFailure>;
    readonly snippets: (
      query: ContentQuery,
      hits: readonly FusedHit[],
    ) => Effect.Effect<(ContentSnippet | null)[], IndexFailure>;
  }
>()("@nimbus/api/implementation/search/Contents") {}

const scope = (access: Access, writable: boolean): SearchScope =>
  access.isAdmin
    ? { type: "all" }
    : {
        type: "grants",
        paths: access.grants.flatMap((grant) =>
          writable && grant.permission === "read" ? [] : [grant.path],
        ),
      };

const isError = Schema.is(Schema.instanceOf(Error));
const unavailable = (failure: DriveFailure | DriveRefusal | PathError) =>
  Predicate.isTagged(failure, "DriveFailure")
    ? isError(failure.cause) && Predicate.hasProperty(failure.cause, "syscall")
    : failure.code === "NOT_FOUND" ||
      failure.code === "FORBIDDEN" ||
      failure.code === "BAD_REQUEST";

// external: A stale index must never disclose a path or snippet without a current grant and stat.
const verified = Effect.fn("Search.verified")(function* <
  Hit extends { path: string },
>(access: Access, hits: readonly Hit[], writable: boolean) {
  const checked = yield* Effect.forEach(
    hits,
    (hit) => {
      if (!access.can(hit.path, writable ? "write" : "read"))
        return Effect.succeed(null);
      return entry(hit.path).pipe(
        Effect.map((file) => ({ hit, file })),
        Effect.catchIf(unavailable, () => Effect.succeed(null)),
      );
    },
    { concurrency: "unbounded" },
  );
  return checked.filter((item) => item !== null);
});

export const entries = Effect.fn("Search.entries")(function* (
  access: Access,
  root: string,
  query: string,
  limit: number,
  options: SearchOptions,
) {
  const index = yield* Names;
  const destinations = options.find === "destinations";
  const caller = access.user.id;
  const answer = yield* index.search(
    {
      query,
      root,
      limit,
      scope: scope(access, destinations),
      only: destinations ? "folders" : undefined,
      depth: options.depth,
      cursor:
        options.cursor === undefined
          ? undefined
          : (SearchCursor.open(options.cursor, caller) ?? ""),
      history: options.history,
    },
    { caller, signal: options.signal },
  );
  const cursor = answer.next;
  const matches = yield* verified(access, answer.hits, destinations);
  return {
    entries: matches.map(({ hit, file }): SearchEntry => ({
      ...file,
      match: hit.match,
      highlight: SearchHighlight.forPath(hit.path, answer.terms, answer.split),
    })),
    truncated: answer.truncated,
    total: answer.total,
    next:
      cursor === null
        ? null
        : yield* check("seal search cursor", () =>
            SearchCursor.seal(cursor, caller),
          ),
    restarted: answer.restarted,
    complete: answer.complete,
  };
});

export const content = Effect.fn("Search.content")(function* (
  access: Access,
  root: string,
  typed: string,
  page: { limit: number; offset: number; ranking?: ContentRanking },
  signal?: AbortSignal,
) {
  const query = ContentQuery.parse(typed);
  if (query === null)
    return {
      entries: [],
      total: 0,
      more: false,
      complete: true,
      ranking: "words" as const,
    };
  const index = yield* Contents;
  const answer = yield* index.search(
    {
      query,
      text: typed,
      filter: { root, scope: scope(access, false) },
      limit: page.limit,
      offset: page.offset,
      ranking: page.ranking,
    },
    { caller: access.user.id, signal },
  );
  const checked = yield* verified(access, answer.hits, false);
  const kept = checked.filter(({ file }) => file.type === "file");
  const snippets = yield* index.snippets(
    query,
    kept.map(({ hit }) => hit),
  );
  const entries: ContentEntry[] = [];
  kept.forEach(({ file }, i) => {
    const snippet = snippets[i];
    if (snippet)
      entries.push({
        name: file.name,
        path: file.path,
        type: file.type,
        mtime: file.mtime,
        size: file.size,
        snippet,
      });
  });
  return {
    entries,
    total: answer.total,
    more: page.offset + answer.hits.length < answer.total,
    complete: answer.complete,
    ranking: answer.ranking,
  };
});
