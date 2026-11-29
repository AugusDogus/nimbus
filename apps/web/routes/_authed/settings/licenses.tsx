import { createFileRoute } from "@tanstack/react-router";
import { LicensesPage } from "@/app/settings/licenses/licenses-page";
import { trpc } from "@/lib/trpc";

export const Route = createFileRoute("/_authed/settings/licenses")({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(
      trpc.appearance.iconSets.queryOptions(),
    ),
  component: LicensesPage,
});
