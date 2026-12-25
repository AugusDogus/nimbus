import { queryClient } from "@/lib/trpc";

/**
 * Reloads public links after one changed: their lists, and the Sharing section of any file's
 * details, since a link can open several items and those inside them.
 */
export const refreshPublicLinks = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: ["shares"] }),
    queryClient.invalidateQueries({ queryKey: ["details", "sharing"] }),
  ]);
