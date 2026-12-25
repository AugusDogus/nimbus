import { useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { useEffect, useMemo, useRef, useState } from "react";
import { trpcClient } from "@/lib/trpc";
import type { WebRouter } from "@/server/web-router";
import { SearchProblem } from "./search-problem";

type ContentOutput = inferRouterOutputs<WebRouter>["catalog"]["searchText"];
export type ContentResultEntry = ContentOutput["entries"][number];

/** Matches asked for at once; a page's offset counts matches, shown or dropped. */
const PAGE = 50;

/** Files found by their words, as far as they have loaded. */
export type ContentSearchState = {
  entries: ContentResultEntry[];
  /** Matches inside files the caller can read, loaded or not. */
  total: number;
  more: boolean;
  /** False until every file has been read once, so some matches may be missing. */
  complete: boolean;
  /** The first page answered, or failed: an empty list really means none. */
  settled: boolean;
  loadingMore: boolean;
  problem: SearchProblem | null;
  retry: () => void;
  loadMore: () => void;
};

const retryable = (failures: number, error: unknown) =>
  SearchProblem.of(error).kind === "failed" && failures < 3;

/**
 * A search inside files, started once `enabled` (after the names answer, so typing stays as
 * fast as it was). Later pages continue the first
 * one's ranking by offset; a refetched first page drops them.
 */
export function useContentSearch(
  query: string,
  enabled: boolean,
): ContentSearchState {
  const active = query.trim().length > 0;
  const first = useQuery({
    queryKey: ["catalog", "searchText", query],
    queryFn: ({ signal }) =>
      trpcClient.catalog.searchText.query(
        { query, path: "", limit: PAGE, offset: 0 },
        { signal },
      ),
    enabled: active && enabled,
    staleTime: 5_000,
    retry: retryable,
  });
  const [later, setLater] = useState<{
    query: string;
    base: number;
    pages: ContentOutput[];
    loading: boolean;
    error: unknown;
  }>({ query: "", base: 0, pages: [], loading: false, error: null });
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const own =
    later.query === query && later.base === first.dataUpdatedAt ? later : null;
  const data = first.data;
  const pages = useMemo(
    () => (data ? [data, ...(own?.pages ?? [])] : []),
    [data, own],
  );
  const entries = useMemo(() => {
    const seen = new Set<string>();
    return pages
      .flatMap((page) => page.entries)
      .filter((entry) => {
        if (seen.has(entry.path)) return false;
        seen.add(entry.path);
        return true;
      });
  }, [pages]);
  const last = pages.at(-1);
  const loadMore = () => {
    if (!data || !last?.more || own?.loading) return;
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    const base = first.dataUpdatedAt;
    const loaded = own?.pages ?? [];
    setLater({ query, base, pages: loaded, loading: true, error: null });
    trpcClient.catalog.searchText
      .query(
        {
          query,
          path: "",
          limit: PAGE,
          offset: PAGE * (loaded.length + 1),
          ranking: data.ranking,
        },
        { signal: controller.signal },
      )
      .then(
        (page) => {
          if (controller.signal.aborted) return;
          setLater({
            query,
            base,
            pages: [...loaded, page],
            loading: false,
            error: null,
          });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          setLater({ query, base, pages: loaded, loading: false, error });
        },
      );
  };
  const failure = first.error ?? own?.error ?? null;
  return {
    entries: active ? entries : [],
    total: data?.total ?? 0,
    more: last?.more ?? false,
    complete: data?.complete ?? true,
    settled: !active || data !== undefined || first.isError,
    loadingMore: own?.loading ?? false,
    problem: failure === null ? null : SearchProblem.of(failure),
    retry: () => {
      if (first.isError) void first.refetch();
      else loadMore();
    },
    loadMore,
  };
}
