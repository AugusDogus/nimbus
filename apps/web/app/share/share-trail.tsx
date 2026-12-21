import { Fragment } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { publicShareQuery } from "./share-result";

/**
 * Where a visitor is inside a link: its top, by the name its page showed there, then each folder
 * on the way, each a step back. Shown once they leave the top, so its code loads then.
 */
export default function ShareTrail({
  token,
  path,
  onOpen,
}: {
  token: string;
  path: string;
  onOpen: (path: string) => void;
}) {
  const top = useQueryClient().getQueryData(
    publicShareQuery(token, "").queryKey,
  );
  const segments = path.split("/");
  const crumbs = [
    { name: top?.kind === "open" ? top.entry.name : "Shared items", path: "" },
    ...segments.map((name, index) => ({
      name,
      path: segments.slice(0, index + 1).join("/"),
    })),
  ];
  return (
    <nav aria-label="Breadcrumbs" className="-mt-3 min-w-0">
      <ol className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-sm text-muted-foreground">
        {crumbs.map((crumb, index) => (
          <Fragment key={crumb.path}>
            {index > 0 && <li aria-hidden="true">/</li>}
            <li className="min-w-0 [overflow-wrap:anywhere]">
              {index === crumbs.length - 1 ? (
                <span aria-current="page" className="text-foreground">
                  {crumb.name}
                </span>
              ) : (
                <button
                  type="button"
                  className="rounded-sm underline-offset-4 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:py-2"
                  onClick={() => onOpen(crumb.path)}
                >
                  {crumb.name}
                </button>
              )}
            </li>
          </Fragment>
        ))}
      </ol>
    </nav>
  );
}
