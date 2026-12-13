import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { queryClient, trpcClient } from "@/lib/trpc";
import type { ActivityPage } from "./file-facts";

const info = (path: string) =>
  queryOptions({
    queryKey: ["details", "info", path],
    queryFn: () => trpcClient.details.info.query({ path }),
  });

const sharing = (path: string) =>
  queryOptions({
    queryKey: ["details", "sharing", path],
    queryFn: () => trpcClient.details.sharing.query({ path }),
  });

const activity = (path: string) =>
  infiniteQueryOptions({
    queryKey: ["details", "activity", path],
    queryFn: ({ pageParam }: { pageParam: ActivityPage["next"] }) =>
      trpcClient.details.activity.query({
        path,
        ...(pageParam === null ? {} : { before: pageParam }),
      }),
    initialPageParam: null,
    getNextPageParam: (page) => page.next,
  });

/** Only warm sidebar data. Never open the file, compute a hash or reveal a photo's location. */
function prefetch(path: string) {
  void queryClient.prefetchQuery(info(path));
  void queryClient.prefetchQuery(sharing(path));
  void queryClient.prefetchInfiniteQuery(activity(path));
}

export const DetailsQueries = { info, sharing, activity, prefetch } as const;
