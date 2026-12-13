import { TRPCError } from "@trpc/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { DriveRefusal, PathError } from "./contracts/drive";
import type { Access } from "./access";
import {
  SearchFailure,
  type SearchAnswer,
  type Caller,
  type SearchOptions,
} from "./contracts/search";
import type { SearchRequest } from "./search-index";
import { DriveFailure, io, runDrive } from "./drive-runtime";
import * as Search from "./implementation/search";

export { SearchFailure };
export type {
  SearchAnswer,
  SearchEntry,
  SearchOptions,
} from "./contracts/search";

/**
 * The drive index: one model of the tree, built by one crawl and kept current
 * by the file watcher, that answers filename searches and storage usage. The
 * web server runs it in a worker.
 */
export type SearchService = {
  /**
   * `caller` (a user id) is who asks, for bounding each caller's searches;
   * `signal` aborts a search nobody waits for any more, so it stops using
   * the index.
   */
  search: (request: SearchRequest, options: Caller) => Promise<SearchAnswer>;
  /** Bytes in every indexed file, once the first crawl after startup has finished. */
  usage: () => Promise<number>;
};

const missing = new SearchFailure({
  code: "INTERNAL_SERVER_ERROR",
  message:
    "The drive index is not running in this server process. Restart Nimbus with `bun run start`; your files are unaffected.",
});
let provided: Search.Names["Service"] = {
  usage: missing,
  search: () => missing,
};

export const namesLayer = Layer.sync(Search.Names, () => provided);

export const provideNameIndex = (service: Search.Names["Service"]) => {
  provided = service;
};

export const provideSearchService = (service: SearchService) =>
  provideNameIndex({
    usage: io("read indexed drive usage", () => service.usage()),
    search: (request, options) =>
      io("search names", () => service.search(request, options)),
  });

const isSearchFailure = Schema.is(SearchFailure);
export const adaptSearchError = <
  A,
  E extends DriveFailure | DriveRefusal | PathError,
  R,
>(
  effect: Effect.Effect<A, E | SearchFailure, R>,
) =>
  Effect.mapError(effect, (failure) =>
    isSearchFailure(failure)
      ? new DriveFailure({
          operation: "query search worker",
          cause: new TRPCError({
            code: failure.code,
            message: failure.message,
            cause: failure.cause,
          }),
        })
      : failure,
  );

export const driveUsageEffect = Search.Names.use((index) => index.usage).pipe(
  Effect.provide(namesLayer),
  adaptSearchError,
);

export const driveUsage = () => runDrive(driveUsageEffect);

export const searchEntries = (
  access: Access,
  root: string,
  query: string,
  limit: number,
  options: SearchOptions = {},
) =>
  runDrive(
    Search.entries(access, root, query, limit, options).pipe(
      Effect.provide(namesLayer),
      adaptSearchError,
    ),
  );
