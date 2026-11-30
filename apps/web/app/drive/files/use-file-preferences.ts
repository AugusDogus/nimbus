import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";

import type { UserPreferences } from "@nimbus/api/context";

import { queryClient, trpcClient } from "@/lib/trpc";
import { resolveListGrouping } from "./list-grouping";

const defaultPreferences: UserPreferences = {
  view: "list",
  sortField: "name",
  sortDirection: "asc",
  groupLists: true,
  listGrouping: {},
};

export const prefsQueryOptions = queryOptions<UserPreferences>({
  queryKey: ["prefs"],
  queryFn: () => trpcClient.prefs.get.query(),
});

/**
 * Whether folder listings under these preferences need sizes and modification times: to sort by
 * them, or to show them, as a folder without groups does in its columns.
 */
export const needsStats = (prefs: UserPreferences) =>
  prefs.sortField === "modified" ||
  prefs.sortField === "size" ||
  resolveListGrouping(prefs, "files") === "none";

export const useFilePreferences = (enabled: boolean) => {
  const prefsQuery = useQuery({ ...prefsQueryOptions, enabled });

  const prefs = prefsQuery.data ?? defaultPreferences;

  const prefsMutation = useMutation({
    mutationFn: (next: UserPreferences) => trpcClient.prefs.set.mutate(next),
  });

  const updatePreferences = (partial: Partial<UserPreferences>) => {
    const next: UserPreferences = { ...prefs, ...partial };
    queryClient.setQueryData(["prefs"], next);
    prefsMutation.mutate(next);
  };

  return {
    prefs,
    updatePreferences,
  };
};
