import { FileName } from "@/components/file-name";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Download, File, Folder } from "lucide-react";
import { useMemo, useState } from "react";
import { lazyComponent } from "@/components/lazy-component";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ByteSize } from "@/lib/byte-size";
import { FileInspection, type ArchiveListing } from "@/lib/file-inspection";
import { FileKind } from "@/lib/file-kind";
import { useLocalTime } from "@/lib/use-local-time";
import { cn } from "@/lib/utils";
import { ArchiveTree, type ArchiveNode } from "./archive-tree";
import BinaryView, { PreviewError } from "./binary-view";

export { BinaryView };
export { default as DatabaseView } from "./database-view";
import { PreviewShape, TextFrameLoading } from "./preview-shape";
import { TEXT_LIMIT, TextContent } from "./text-content";

const CodeView = lazyComponent(
  () => import("./code-view"),
  <Skeleton
    aria-label="Loading preview"
    className="size-full rounded-none motion-reduce:animate-none"
  />,
);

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

const rowButton =
  "flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * One entry's row: a folder opens and closes, text and images open in the preview, and a file
 * can be downloaded when allowed.
 */
function Row({
  node,
  depth,
  open,
  onToggle,
  onOpen,
  download,
}: {
  node: ArchiveNode;
  depth: number;
  open: boolean;
  onToggle: () => void;
  /** Present when the entry can be shown here. */
  onOpen: (() => void) | null;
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
      <FileName name={node.name} />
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
          className={rowButton}
        >
          {label}
        </button>
      ) : onOpen !== null ? (
        <button
          type="button"
          onClick={onOpen}
          className={cn(rowButton, "hover:underline")}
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

/** An entry's text, as the text preview shows a file's. */
function EntryText({
  content,
  name,
}: {
  content: UseQueryResult<TextContent>;
  name: string;
}) {
  if (content.isPending)
    return (
      <Skeleton
        aria-label="Loading preview"
        className="size-full rounded-none motion-reduce:animate-none"
      />
    );
  if (content.isError)
    return (
      <p role="alert" className="p-6 text-center text-sm">
        {content.error.message}
      </p>
    );
  const data = content.data;
  if (data.type !== "text")
    return (
      <p className="p-6 text-center text-sm text-muted-foreground">
        This file contains binary data and cannot be shown as text.
      </p>
    );
  const kind = FileKind.of(name);
  return kind.type === "code" ? (
    <CodeView text={data.text} language={kind.language} />
  ) : (
    <pre className="whitespace-pre-wrap break-words p-4 font-mono text-sm">
      {data.text}
    </pre>
  );
}

/**
 * One entry of the archive, shown in place of the list, which Back returns to; or the file a
 * compressed file holds, which has no list to go back to.
 */
function EntryView({
  node,
  endpoint,
  downloads,
  onBack,
}: {
  node: ArchiveNode;
  endpoint: string;
  downloads: boolean;
  onBack: (() => void) | null;
}) {
  const [failed, setFailed] = useState(false);
  const url = FileInspection.entryUrl(endpoint, node.path);
  const view = FileInspection.entryView(node.name);
  const content = useQuery({
    queryKey: ["inspect", "entry", url],
    queryFn: ({ signal }) =>
      TextContent.load(url, signal, FileKind.of(node.name)),
    staleTime: 0,
    gcTime: 0,
    enabled: view === "text",
  });
  // Text shows its first part, however large; an image or a download needs all of it.
  const tooLarge = FileInspection.tooLarge(node.size);
  const cut = content.data?.type === "text" && content.data.truncated;
  return (
    <>
      <div className={PreviewShape.frame} data-preview-scroll>
        {(view === "image" && tooLarge) || failed ? (
          <p className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {failed
              ? "This image cannot be shown."
              : `Images over ${ByteSize.format(FileInspection.maxEntryBytes)} cannot be shown from an archive.`}
          </p>
        ) : view === "image" ? (
          <img
            src={url}
            alt={node.name}
            decoding="async"
            onError={() => setFailed(true)}
            className="size-full object-contain"
          />
        ) : (
          <EntryText content={content} name={node.name} />
        )}
      </div>
      <div className={PreviewShape.actions}>
        {onBack !== null && (
          <Button
            variant="ghost"
            size="compact"
            leadingIcon={ArrowLeft}
            onClick={onBack}
          >
            Back
          </Button>
        )}
        <span className="min-w-0 flex-1 truncate">
          {cut
            ? `${node.path} (first ${ByteSize.format(TEXT_LIMIT)})`
            : node.path}
        </span>
        {downloads && !tooLarge && (
          <Button
            variant="ghost"
            size="compact"
            leadingIcon={Download}
            aria-label={`Download ${node.name}`}
            render={
              <a
                href={FileInspection.entryUrl(endpoint, node.path, true)}
                download
              />
            }
          >
            Download
          </Button>
        )}
      </div>
    </>
  );
}

const truncation = {
  entries:
    "Showing the first entries only. Download the archive to see all of it.",
  time: "Showing the entries read in time. Download the archive to see all of it.",
  damaged:
    "Showing the entries read before an error. The archive may be damaged or incomplete.",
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
  const [opened, setOpened] = useState<ArchiveNode | null>(null);
  const rows = ArchiveTree.rows(tree, open);
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  if (opened !== null)
    return (
      <EntryView
        node={opened}
        endpoint={endpoint}
        downloads={downloads}
        onBack={() => setOpened(null)}
      />
    );
  const entries = listing.type === "entries";
  const [only] = tree;
  // A compressed file holds one file: it shows straight away when it can.
  if (
    !entries &&
    only !== undefined &&
    FileInspection.entryView(only.name) !== null
  )
    return (
      <EntryView
        node={only}
        endpoint={endpoint}
        downloads={downloads}
        onBack={null}
      />
    );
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
                onOpen={
                  entries &&
                  node.type === "file" &&
                  FileInspection.entryView(node.name) !== null
                    ? () => setOpened(node)
                    : null
                }
                download={
                  downloads &&
                  node.type === "file" &&
                  !FileInspection.tooLarge(node.size)
                    ? FileInspection.entryUrl(endpoint, node.path, true)
                    : null
                }
              />
            ))}
          </ul>
        )}
      </div>
      <div className={PreviewShape.actions}>
        {entries && listing.truncated !== null && (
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
export default function ArchiveView({ url }: { url: string }) {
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
    return <BinaryView url={url} />;
  return (
    <Entries
      key={endpoint}
      listing={data.listing}
      endpoint={endpoint}
      downloads={data.downloads}
    />
  );
}
