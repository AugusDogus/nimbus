import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AdminSettings } from "@/app/settings/admin/admin-settings";
import { BackupSettings } from "@/app/settings/admin/backup-settings";
import { lazyComponent } from "@/components/lazy-component";
import { trpc } from "@/lib/trpc";

/** Far down the page and only for administrators: its code loads with it, not at startup. */
const UpdateSettings = lazyComponent(async () => ({
  default: (await import("@/app/settings/admin/update-settings"))
    .UpdateSettings,
}));

const AdminOnly = lazyComponent(
  () => import("@/app/settings/admin/admin-only"),
);

export const Route = createFileRoute("/_authed/settings/admin/")({
  // The lists arrive with the page, so nothing below them moves when they do. Their code, with
  // the auth client's, loads with the page rather than at startup.
  loader: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(
      trpc.access.me.queryOptions(),
    );
    if (!me.isAdmin) return;
    const { AdminQueries } = await import("@/app/settings/admin/admin-queries");
    await Promise.all([
      context.queryClient.prefetchQuery(AdminQueries.users),
      context.queryClient.prefetchQuery(AdminQueries.groups),
    ]);
  },
  component: function AdminPage() {
    const { data: me } = useSuspenseQuery(trpc.access.me.queryOptions());
    if (!me.isAdmin) return <AdminOnly />;
    return (
      <div className="space-y-8">
        <AdminSettings currentUserId={me.id} />
        <UpdateSettings />
        <BackupSettings />
      </div>
    );
  },
});
