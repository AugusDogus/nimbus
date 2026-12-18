import { FileName } from "@/components/file-name";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Download, FileArchive } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { lazyComponent } from "@/components/lazy-component";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ByteSize } from "@/lib/byte-size";
import { FileInspection, type ArchiveListing } from "@/lib/file-inspection";
import { FileKind } from "@/lib/file-kind";
import { NimbusIcon } from "../nimbus-icon";
import { When } from "../when";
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

/** Rows rendered at first, and added by Show more: a flat archive's folder can hold thousands. */
const rowStep = 500;

const items = (count: number) =>
  count === 1 ? "1 item" : `${count.toLocaleString()} items`;

/** A row's columns after its name, lined up down the list and under the column titles. */
const sizeColumn =
  "w-20 shrink-0 text-right text-xs tabular-nums text-muted-foreground";
const timeColumn =
  "hidden w-28 shrink-0 text-right text-xs tabular-nums text-muted-foreground @lg:block";

/**
 * One entry's row, as the file browser's list draws one: a folder opens in the list's place, a
 * file opens on its own, with its preview and download.
 */
function Row({
  node,
  now,
  onOpen,
}: {
  node: ArchiveNode;
  /** The time the list opened, which its short times count back from. */
  now: number;
  /** Absent for an entry that cannot be opened, such as a link. */
  onOpen: (() => void) | null;
}) {
  const content = (
    <>
      <NimbusIcon
        type={node.type}
        name={node.name}
        className="size-5 shrink-0 text-muted-foreground"
      />
      <FileName name={node.name} className="min-w-0 flex-1 text-sm" />
      <span className={sizeColumn}>
        {node.type === "dir"
          ? items(node.children.length)
          : node.size === null
            ? "—"
            : ByteSize.format(node.size)}
      </span>
      <span
        className={timeColumn}
        title={node.mtime === null ? undefined : When.full(node.mtime)}
      >
        {node.mtime === null ? "" : When.short(node.mtime, now)}
      </span>
    </>
  );
  const row = "flex h-12 w-full items-center gap-3 rounded-lg px-3 text-left";
  return (
    <li>
      {onOpen === null ? (
        <div className={row}>{content}</div>
      ) : (
        <button
          type="button"
          onClick={onOpen}
          className={`${row} hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-ring`}
        >
          {content}
        </button>
      )}
    </li>
  );
}

/** The folders entered, after a button back to the archive's top level. */
function Path({
  trail,
  onGo,
}: {
  trail: readonly ArchiveNode[];
  /** Goes to the folder `depth` deep, the top level at 0. */
  onGo: (depth: number) => void;
}) {
  return (
    <nav
      aria-label="Folders in the archive"
      className="flex min-w-0 items-center gap-0.5 overflow-x-auto whitespace-nowrap"
    >
      <Button
        variant="ghost"
        size="icon-compact"
        aria-label="Top of the archive"
        aria-current={trail.length === 0 ? "location" : undefined}
        onClick={() => onGo(0)}
      >
        <FileArchive />
      </Button>
      {trail.map((folder, index) => (
        <Fragment key={folder.path}>
          <ChevronRight
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground/70"
          />
          {index === trail.length - 1 ? (
            <span
              aria-current="location"
              className="px-1.5 font-medium text-foreground"
            >
              {folder.name}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => onGo(index + 1)}
              className="rounded-md px-1.5 py-1 hover:bg-accent/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              {folder.name}
            </button>
          )}
        </Fragment>
      ))}
    </nav>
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
  const note = view === null || (view === "image" && tooLarge) || failed;
  return (
    <>
      <div
        className={PreviewShape.frame}
        data-preview-scroll
        // Only a note to read: a page that fills the window with a preview fits it instead.
        data-fits-content={note || undefined}
      >
        {note ? (
          <p className="flex h-full min-h-48 items-center justify-center text-pretty p-6 text-center text-sm text-muted-foreground">
            {failed
              ? "This image cannot be shown."
              : view === "image"
                ? `Images over ${ByteSize.format(FileInspection.maxEntryBytes)} cannot be shown from an archive.`
                : !downloads
                  ? "This kind of file cannot be shown here."
                  : tooLarge
                    ? `Files over ${ByteSize.format(FileInspection.maxEntryBytes)} cannot be downloaded on their own. Download the whole archive to get this one.`
                    : "This kind of file cannot be shown here. Download it to open it."}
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
  const [trail, setTrail] = useState(() => ArchiveTree.start(tree));
  const [now] = useState(() => Date.now());
  const [shown, setShown] = useState(rowStep);
  const [opened, setOpened] = useState<ArchiveNode | null>(null);
  const list = useRef<HTMLUListElement>(null);
  // Set once a folder is entered or left, whose first row then takes the focus from the
  // button that went there, which is gone.
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current || opened !== null) return;
    moved.current = false;
    list.current?.querySelector("button")?.focus();
  }, [trail, opened]);
  const go = (next: ArchiveNode[]) => {
    moved.current = true;
    setShown(rowStep);
    setTrail(next);
  };
  if (opened !== null)
    return (
      <EntryView
        node={opened}
        endpoint={endpoint}
        downloads={downloads}
        onBack={() => {
          moved.current = true;
          setOpened(null);
        }}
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
  const nodes = ArchiveTree.inside(tree, trail);
  const total = ArchiveTree.total(tree);
  return (
    <>
      {/* A page that fills the window with a preview fits this list's height instead. */}
      <div
        data-fits-content
        className="@container flex min-h-32 w-full flex-1 flex-col overflow-hidden rounded-md border bg-card"
      >
        <div className="flex min-h-11 shrink-0 items-center gap-3 border-b px-1.5 text-sm text-muted-foreground">
          <Path trail={trail} onGo={(depth) => go(trail.slice(0, depth))} />
          <span className="ml-auto hidden shrink-0 pr-1.5 text-xs tabular-nums @lg:block">
            {total.files === 1
              ? "1 file"
              : `${total.files.toLocaleString()} files`}
            {total.bytes > 0 && ` · ${ByteSize.format(total.bytes)} unpacked`}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto" data-preview-scroll>
          {nodes.length === 0 ? (
            <p className="flex h-full min-h-32 items-center justify-center p-6 text-sm text-muted-foreground">
              {trail.length === 0
                ? "This archive is empty"
                : "This folder is empty"}
            </p>
          ) : (
            <>
              <div
                aria-hidden
                className="hidden h-9 items-center gap-3 px-4.5 text-xs font-medium text-muted-foreground @lg:flex"
              >
                <span className="size-5 shrink-0" />
                <span className="flex-1">Name</span>
                <span className="w-20 shrink-0 text-right">Size</span>
                <span className="w-28 shrink-0 text-right">Modified</span>
              </div>
              <ul
                ref={list}
                aria-label="Archive contents"
                className="min-w-0 px-1.5 pb-1.5 @max-lg:pt-1.5"
              >
                {nodes.slice(0, shown).map((node) => (
                  <Row
                    key={node.path}
                    node={node}
                    now={now}
                    onOpen={
                      node.type === "dir"
                        ? () => go([...trail, node])
                        : node.type === "file"
                          ? () => setOpened(node)
                          : null
                    }
                  />
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
      <div className={PreviewShape.actions}>
        {entries && listing.truncated !== null && (
          <p className="text-pretty">{truncation[listing.truncated]}</p>
        )}
        {nodes.length > shown && (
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
 * An archive's contents as the server lists them, browsed like a folder: its folders open in the
 * list's place, and each entry shows its size and time. A file that is not an archive after all shows as bytes.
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
