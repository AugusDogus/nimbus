import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, File, Folder } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { ByteSize } from "@/lib/byte-size";
import { FileInspection, type ArchiveListing } from "@/lib/file-inspection";
import { useLocalTime } from "@/lib/use-local-time";
import { cn } from "@/lib/utils";
import { ArchiveTree, type ArchiveNode } from "./archive-tree";
import BinaryView, { PreviewError } from "./binary-view";
import { PreviewShape, TextFrameLoading } from "./preview-shape";

/** The date on a phone, where the row is narrow, and the date and time elsewhere. */
function Modified({ mtime }: { mtime: number }) {
  const date = useLocalTime(mtime, "date");
  const time = useLocalTime(mtime, "datetime");
  return (
    <>
      <span className="sm:hidden">{date}</span>
      <span className="hidden sm:inline sm:w-40 sm:text-right">{time}</span>
    </>
  );
}

/** Rows rendered at first, and added by Show more: a flat archive can hold thousands. */
const rowStep = 500;

/** One entry's row: a folder opens and closes, a file can be downloaded when allowed. */
function Row({
  node,
  depth,
  open,
  onToggle,
  download,
}: {
  node: ArchiveNode;
  depth: number;
  open: boolean;
  onToggle: () => void;
  download: string | null;
}) {
  const folder = node.type === "dir";
  const size =
    node.size === null ? (folder ? "" : "—") : ByteSize.format(node.size);
  const label = (
    <>
      {folder ? (
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      ) : (
        <span aria-hidden className="size-4 shrink-0" />
      )}
      {folder ? (
        <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <File aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 truncate">{node.name}</span>
    </>
  );
  return (
    <li
      className="flex min-h-9 items-center gap-2 border-b border-border/60 pr-2 text-sm last:border-b-0"
      style={{ paddingLeft: `${0.5 + depth * 1.25}rem` }}
    >
      {folder ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {label}
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {label}
        </span>
      )}
      <span className="flex shrink-0 flex-col items-end text-xs tabular-nums text-muted-foreground sm:flex-row sm:items-center sm:gap-4">
        <span className="sm:w-16 sm:text-right">{size}</span>
        {node.mtime !== null && <Modified mtime={node.mtime} />}
      </span>
      {download !== null && (
        <Button
          variant="ghost"
          size="icon-compact"
          aria-label={`Download ${node.name}`}
          render={<a href={download} download />}
        >
          <Download />
        </Button>
      )}
    </li>
  );
}

const truncation = {
  entries:
    "Showing the first entries only. Download the archive to see all of it.",
  time: "Showing the entries read in time. Download the archive to see all of it.",
} as const;

function Entries({
  listing,
  endpoint,
  downloads,
}: {
  listing: Exclude<ArchiveListing, { type: "unreadable" }>;
  endpoint: string;
  downloads: boolean;
}) {
  const tree = useMemo(
    () =>
      listing.type === "entries"
        ? ArchiveTree.build(listing.entries)
        : [
            {
              name: listing.name,
              path: listing.name,
              type: "file" as const,
              size: listing.size,
              mtime: null,
              children: [],
            },
          ],
    [listing],
  );
  const [open, setOpen] = useState(() => ArchiveTree.initiallyOpen(tree));
  const [shown, setShown] = useState(rowStep);
  const rows = ArchiveTree.rows(tree, open);
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  return (
    <>
      <div className={PreviewShape.frame} data-preview-scroll>
        {rows.length === 0 ? (
          <p className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
            This archive is empty
          </p>
        ) : (
          <ul aria-label="Archive contents" className="min-w-0">
            {rows.slice(0, shown).map(({ node, depth }) => (
              <Row
                key={node.path}
                node={node}
                depth={depth}
                open={open.has(node.path)}
                onToggle={() => toggle(node.path)}
                download={
                  downloads &&
                  listing.type === "entries" &&
                  node.type === "file"
                    ? FileInspection.entryUrl(endpoint, node.path, true)
                    : null
                }
              />
            ))}
          </ul>
        )}
      </div>
      <div className={PreviewShape.actions}>
        {listing.type === "entries" && listing.truncated !== null && (
          <p className="text-pretty">{truncation[listing.truncated]}</p>
        )}
        {rows.length > shown && (
          <Button
            className="ml-auto"
            variant="ghost"
            size="compact"
            onClick={() => setShown((count) => count + rowStep)}
          >
            Show more
          </Button>
        )}
      </div>
    </>
  );
}

/**
 * An archive's contents as the server lists them: folders that open and close, with each
 * entry's size and time. A file that is not an archive after all shows as bytes.
 */
export default function ArchiveView({
  name,
  url,
}: {
  name: string;
  url: string;
}) {
  const endpoint = FileInspection.endpoint(url);
  const contents = useQuery({
    queryKey: ["inspect", "archive", endpoint],
    queryFn: ({ signal }) =>
      endpoint === null
        ? Promise.reject(new Error("This archive cannot be read here."))
        : FileInspection.archive(endpoint, signal),
    staleTime: 0,
    gcTime: 0,
  });
  if (contents.isPending) return <TextFrameLoading />;
  if (contents.isError)
    return <PreviewError message={contents.error.message} />;
  const data = contents.data;
  if (
    endpoint === null ||
    data.type !== "archive" ||
    data.listing.type === "unreadable"
  )
    return <BinaryView name={name} url={url} />;
  return (
    <Entries
      key={endpoint}
      listing={data.listing}
      endpoint={endpoint}
      downloads={data.downloads}
    />
  );
}
