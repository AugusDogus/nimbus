import { useQuery } from "@tanstack/react-query";
import { lazyComponent } from "@/components/lazy-component";
import { sessionQuery } from "@/lib/session-query";

// Signed in, the page opens in the app; its code loads only then.
const SignedInNotFound = lazyComponent(
  () => import("@/app/drive/signed-in-not-found"),
);

/**
 * Shown for addresses that match no page. Signed in, it is a page of the app with a way back;
 * otherwise it has the wording Next.js used. It loads only when an address matches no page.
 */
export default function PageNotFound() {
  const session = useQuery(sessionQuery);
  if (session.isPending) return null;
  if (session.data) return <SignedInNotFound session={session.data} />;
  return (
    <div className="flex min-h-dvh items-center justify-center gap-5 p-6 text-center">
      <h1 className="border-r border-border pr-5 text-2xl font-medium">404</h1>
      <h2 className="text-sm">This page could not be found.</h2>
    </div>
  );
}
