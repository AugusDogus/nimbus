import { FileName } from "@/components/file-name";
import { PublicLinksIntro, PublicLinksLoading } from "./shared-pending";
import { useState } from "react";
import { lazyComponent } from "@/components/lazy-component";
import { useQuery } from "@tanstack/react-query";
import { queryClient, trpcClient, trpc } from "@/lib/trpc";
import { LinkReach } from "@/lib/link-reach";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/alert-dialog";
import type { EditableLink } from "./edit-link-dialog";
import { BreadcrumbTrail } from "../files/breadcrumb-trail";

type Link = Awaited<ReturnType<typeof trpcClient.shares.list.query>>[number];

/**
 * The items a link's row names: all of them when its creator manages them all, otherwise only
 * those they manage, with how many others it opens and how many they can no longer open.
 */
const shownOf = (share: Link) =>
  share.kind === "managed"
    ? { paths: share.targets, others: 0, unreadable: 0 }
    : {
        paths: share.managed,
        others: share.others,
        unreadable: share.unreadable,
      };

/** A link's items as its buttons name them: its first, and how many others. */
const itemsOf = (share: Link, top: string) => {
  const { paths, others, unreadable } = shownOf(share);
  const [first] = paths;
  const rest = paths.length - 1 + others + unreadable;
  return first === undefined
    ? `${rest + 1} ${rest === 0 ? "item" : "items"} you no longer manage`
    : LinkReach.named(BreadcrumbTrail.name(first, top), rest);
};

/** What the confirmation asks before it changes a link. */
type Pending = { id: string; action: "revoke" | "removeItems" };

// The editor is only needed after a click; keep it out of the page's first load.
const EditLinkDialog = lazyComponent(() => import("./edit-link-dialog"));

export function PublicLinks() {
  const top = useQuery(trpc.access.me.queryOptions()).data?.top ?? "";
  const shares = useQuery({
    queryKey: ["shares"],
    queryFn: () => trpcClient.shares.list.query(),
  });
  const [pending, setPending] = useState<Pending | null>(null);
  const [editing, setEditing] = useState<EditableLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      if (pending.action === "removeItems")
        await trpcClient.shares.removeItems.mutate({ id: pending.id });
      else await trpcClient.shares.revoke.mutate({ id: pending.id });
      setPending(null);
      await queryClient.invalidateQueries({ queryKey: ["shares"] });
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The link could not be changed. It is unchanged. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-6">
      <PublicLinksIntro />
      {(error || shares.error) && (
        <p role="alert" className="text-sm text-destructive">
          {error ?? shares.error?.message}
        </p>
      )}
      {shares.isPending ? (
        <PublicLinksLoading />
      ) : shares.data?.length === 0 ? (
        <p className="text-muted-foreground">No public links yet.</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {shares.data?.map((share) => {
            const { paths, others, unreadable } = shownOf(share);
            const [first] = paths;
            const rest = paths.length - 1 + others;
            const name =
              first === undefined ? (
                <span>{itemsOf(share, top)}</span>
              ) : (
                <>
                  <FileName name={BreadcrumbTrail.spell(first, top)} />
                  {rest > 0 && (
                    <span className="shrink-0 whitespace-pre">
                      {LinkReach.named("", rest)}
                    </span>
                  )}
                </>
              );
            return (
              <li
                key={share.id}
                className="flex flex-wrap items-center gap-3 p-4"
              >
                <div className="min-w-0 flex-1 basis-60">
                  {share.kind === "managed" ? (
                    <a
                      href={`/s/${share.token}`}
                      className="flex text-sm font-medium underline underline-offset-4"
                    >
                      {name}
                    </a>
                  ) : (
                    <p className="flex text-sm font-medium">{name}</p>
                  )}
                  <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                    {share.passwordProtected
                      ? "Password required"
                      : "Anyone with the link"}{" "}
                    ·{" "}
                    {share.expiresAt
                      ? `${share.expiresAt <= shares.dataUpdatedAt ? "Expired" : "Expires"} ${new Date(share.expiresAt).toLocaleString()}`
                      : "No expiry"}{" "}
                    ·{" "}
                    {share.maxDownloads === null
                      ? `${share.downloadCount} ${share.downloadCount === 1 ? "open" : "opens"}`
                      : `${share.downloadCount} of ${share.maxDownloads} opens`}
                    {share.mode === "view" ? " · Preview only" : ""}
                    {unreadable > 0 &&
                      ` · ${unreadable} ${unreadable === 1 ? "item" : "items"} you can no longer open`}
                  </p>
                  {share.kind === "partial" && (
                    <p className="mt-1 text-pretty text-xs text-muted-foreground">
                      You no longer manage every item this link opens, so you
                      cannot copy or change it.
                    </p>
                  )}
                </div>
                {share.kind === "managed" ? (
                  <>
                    <Button
                      size="compact"
                      variant="tertiary"
                      onClick={() =>
                        void (async () => {
                          try {
                            await navigator.clipboard.writeText(
                              `${window.location.origin}/s/${share.token}`,
                            );
                            toast.success("Link copied");
                          } catch {
                            setError(
                              "Copy failed. Open the link and copy its address.",
                            );
                          }
                        })()
                      }
                    >
                      Copy link
                      <span className="sr-only"> to {itemsOf(share, top)}</span>
                    </Button>
                    <Button
                      size="compact"
                      variant="tertiary"
                      onClick={() => setEditing(share)}
                    >
                      Edit
                      <span className="sr-only">
                        {" "}
                        link to {itemsOf(share, top)}
                      </span>
                    </Button>
                  </>
                ) : (
                  first !== undefined && (
                    <Button
                      size="compact"
                      variant="tertiary"
                      onClick={() =>
                        setPending({ id: share.id, action: "removeItems" })
                      }
                    >
                      Remove from link
                      <span className="sr-only">
                        {" "}
                        the items you manage of the link to{" "}
                        {itemsOf(share, top)}
                      </span>
                    </Button>
                  )
                )}
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() => setPending({ id: share.id, action: "revoke" })}
                >
                  Revoke
                  <span className="sr-only">
                    {" "}
                    link to {itemsOf(share, top)}
                  </span>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {editing && (
        <EditLinkDialog link={editing} onClose={() => setEditing(null)} />
      )}
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-balance">
              {pending?.action === "removeItems"
                ? "Remove your items from this link?"
                : "Revoke this link?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.action === "removeItems"
                ? "The link stops opening the items you manage. Its other items stay shared."
                : "People using this link will lose access. Your files remain in your drive."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={() => {
                void confirm();
              }}
            >
              {pending?.action === "removeItems"
                ? "Remove from link"
                : "Revoke link"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
