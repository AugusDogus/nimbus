import { queryOptions } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { trpcClient } from "@/lib/trpc";

/**
 * What Users & groups lists. The page's route loads both before it shows, so the lists arrive
 * with the page rather than pushing the sections below them down.
 */
export const AdminQueries = {
  users: queryOptions({
    queryKey: ["admin", "users"],
    queryFn: async () => {
      const result = await authClient.admin.listUsers({
        query: { limit: 1000 },
      });
      if (result.error)
        throw new Error(result.error.message ?? "Could not load users.");
      return result.data.users;
    },
  }),
  groups: queryOptions({
    queryKey: ["groups"],
    queryFn: () => trpcClient.access.groups.query(),
  }),
} as const;
