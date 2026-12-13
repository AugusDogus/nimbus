import type { WebRouter } from "@/server/web-router";
import {
  createTRPCClient,
  httpBatchLink,
  httpSubscriptionLink,
  loggerLink,
  splitLink,
} from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";

import { CodeLoad } from "./code-load";
import { createQueryClient } from "./query-client";

export const queryClient = createQueryClient();

const batch = () =>
  httpBatchLink<WebRouter>({
    url: "/api/trpc",
    // An answer from a newer build means Nimbus was updated while this page was open.
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      CodeLoad.checkBuild(response.headers.get("Nimbus-Build"));
      return response;
    },
  });

const trpcClient = createTRPCClient<WebRouter>({
  links: [
    loggerLink({
      enabled: (op) =>
        import.meta.env.DEV ||
        (op.direction === "down" && op.result instanceof Error),
    }),
    splitLink({
      condition: (op) => op.type === "subscription",
      true: httpSubscriptionLink({
        url: "/api/trpc",
      }),
      // A batch waits for its slowest query. Keep file reads out of the sidebar's batch.
      false: splitLink({
        condition: (op) =>
          op.path === "details.media" || op.path === "details.hash",
        true: batch(),
        false: batch(),
      }),
    }),
  ],
});

export const trpc = createTRPCOptionsProxy<WebRouter>({
  client: trpcClient,
  queryClient,
});

export { trpcClient };
