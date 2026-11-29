import { createFileRoute } from "@tanstack/react-router";
import { LicensesPage } from "@/app/settings/licenses/licenses-page";

export const Route = createFileRoute("/_authed/settings/licenses")({
  component: LicensesPage,
});
