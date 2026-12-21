import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * What the Public links and File requests tabs show before their lists load: their intros and
 * placeholder rows shaped like the links' rows. The tabs and the server's placeholder for them
 * draw the same.
 */
export function PublicLinksIntro() {
  return (
    <p className="text-pretty text-sm text-muted-foreground">
      Manage public links you created. Use an item’s Share action to create a
      new link.
    </p>
  );
}

/** Rows of a list of links, each a name, a line about it and its 3 actions, as they load. */
function LinkRowsLoading({ label }: { label: string }) {
  return (
    <ul role="status" aria-label={label} className="divide-y rounded-lg border">
      {["w-48", "w-36"].map((width) => (
        <li
          key={width}
          aria-hidden
          className="flex flex-wrap items-center gap-3 p-4"
        >
          <div className="min-w-0 flex-1 basis-60 space-y-2 py-0.5">
            <Skeleton
              className={cn(
                "h-3.5 max-w-full motion-reduce:animate-none",
                width,
              )}
            />
            <Skeleton className="h-3 w-56 max-w-full motion-reduce:animate-none" />
          </div>
          {["w-20", "w-12", "w-16"].map((action) => (
            <Skeleton
              key={action}
              className={cn("h-7 motion-reduce:animate-none", action)}
            />
          ))}
        </li>
      ))}
    </ul>
  );
}

export function PublicLinksLoading() {
  return <LinkRowsLoading label="Loading links" />;
}

export function PublicLinksPending() {
  return (
    <div className="space-y-6">
      <PublicLinksIntro />
      <PublicLinksLoading />
    </div>
  );
}

export function FileRequestsIntro() {
  return (
    <p className="text-pretty text-sm text-muted-foreground">
      Upload links let people without an account add files to a folder. Use a
      folder’s Share action to create one.
    </p>
  );
}

export function FileRequestsLoading() {
  return <LinkRowsLoading label="Loading upload links" />;
}

export function FileRequestsPending() {
  return (
    <div className="space-y-6">
      <FileRequestsIntro />
      <FileRequestsLoading />
    </div>
  );
}
