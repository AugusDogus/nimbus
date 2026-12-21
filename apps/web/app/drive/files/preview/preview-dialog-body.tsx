import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronUp,
  Download,
  ExternalLink,
  File as FileIcon,
  Info,
  Star,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { FileName } from "@/components/file-name";
import { lazyComponent } from "@/components/lazy-component";
import { toast } from "@/lib/toast";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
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
import { Device } from "@/lib/device";
import { FileKind } from "@/lib/file-kind";
import { queryClient as previewCache, trpcClient } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { hasThumbnail, thumbnailSrc } from "../entry-thumbnail";
import { starControl, useStarredPaths } from "../starred";
import type { FileEntry } from "../types";
import { AudioPreview, audioVersion, warmAudio } from "./audio-preview";
import { DetailsQueries } from "./details-queries";
import { DetailsSections } from "./details-panel";
import { FileFacts } from "./file-facts";
// In this chunk, not a lazy one of its own: the dialog's first frame then holds the preview's
// stage and poster, not a placeholder of another shape.
import FilePreview from "./file-preview";
import { readPreference, useRemembered } from "./preview-memory";
import { TextContent } from "./text-content";

const downloadUrl = (path: string) =>
  `/api/files/download?path=${encodeURIComponent(path)}`;
const inlineUrl = (path: string) => `${downloadUrl(path)}&preview=1`;

/** Skip rows passed while scrolling. Only audio gets a speculative media read. */
export function prefetchPreviewDetails(entry: FileEntry, row: HTMLElement) {
  const intended = () =>
    row.isConnected &&
    !row.closest("[inert]") &&
    row.matches(":hover, :focus-visible");
  window.setTimeout(() => {
    if (!intended()) return;
    if (!Device.isNarrow() && readPreference("details", false))
      DetailsQueries.prefetch(entry.path);
    const type = FileKind.of(entry.name).type;
    // A book's card waits for its title and author, so they load ahead too.
    if (type === "book")
      void previewCache.prefetchQuery(DetailsQueries.media(entry));
    if (type !== "audio") return;
    void previewCache.prefetchQuery(DetailsQueries.media(entry));
    // Browser headers can be large. Wait for a longer hover before starting a byte range.
    window.setTimeout(() => {
      if (intended() && row.matches(":hover"))
        warmAudio(entry, inlineUrl(entry.path));
    }, 250);
  }, 100);
}

const SharingDialog = lazyComponent<{
  entry: Pick<FileEntry, "name" | "path" | "type">;
  onClose: () => void;
}>(() =>
  import("../sharing-dialog").then((module) => ({
    default: module.SharingDialog,
  })),
);
const VersionsDialog = lazyComponent(() => import("../versions-dialog"));

/** Keys from editable or media controls stay with those controls. */
const ownsKeys = (target: EventTarget) =>
  target instanceof Element &&
  ((target instanceof HTMLElement && target.isContentEditable) ||
    target.closest(
      "input, textarea, select, video, audio, [role=slider], [data-audio-player]",
    ) !== null);

/** Names longer than this may be shortened, so the title opens to show them whole. */
const LONG_NAME = 22;

/** How far a swipe must go, as a share of the stage's width, to change files. */
const SWIPE_SHARE = 0.2;
const SLIDE_MS = 250;

/** What stands in for a neighbouring file while it slides in: its thumbnail, or its icon. */
function Neighbour({
  entry,
  side,
}: {
  entry: FileEntry | undefined;
  side: "previous" | "next";
}) {
  if (!entry) return null;
  return (
    <div
      aria-hidden
      className={cn(
        "absolute inset-0 grid place-items-center p-4 max-md:p-2",
        side === "previous" ? "-translate-x-full" : "translate-x-full",
      )}
    >
      {hasThumbnail(entry) ? (
        <img
          src={thumbnailSrc(entry)}
          alt=""
          draggable={false}
          decoding="async"
          className="max-h-full max-w-full rounded-md object-contain blur-[2px]"
        />
      ) : (
        <FileIcon className="size-12 text-muted-foreground" strokeWidth={1.5} />
      )}
    </div>
  );
}

export type PreviewDialogProps = {
  entry: FileEntry;
  /** Files in on-screen order, used for previous and next. */
  entries: readonly FileEntry[];
  onNavigate: (entry: FileEntry) => void;
  onClose: () => void;
};

/**
 * A file in the whole window: the media gets the full width, with the file's details on demand
 * beside it (a panel the I key or the info button opens, remembered) or, on a phone, below it
 * (a slim bar that swipes up into a sheet). Files change with the arrow keys, the buttons, or a
 * swipe that drags the file along and slides the next one in.
 */
export default function PreviewDialog({
  entry,
  entries,
  onNavigate,
  onClose,
}: PreviewDialogProps) {
  const url = downloadUrl(entry.path);
  const previewUrl = inlineUrl(entry.path);
  const index = entries.findIndex((item) => item.path === entry.path);
  const previous = index > 0 ? entries[index - 1] : undefined;
  const next =
    index >= 0 && index < entries.length - 1 ? entries[index + 1] : undefined;
  const kind = FileKind.of(entry.name);
  const wide = !Device.useNarrow();
  const queryClient = useQueryClient();
  const panel = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const [dirty, setDirty] = useState(false);
  // Closing with unsaved edits asks first: they can be minutes of typing. A press outside is
  // ignored instead, as a stray tap rather than a choice.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [panelOpen, setPanelOpen] = useRemembered("details", false);
  // Per file: the sheet folds and the full name shortens again when the file changes.
  const [sheetFor, setSheetFor] = useState<string | null>(null);
  const sheetOpen = sheetFor === entry.path;
  const [nameFor, setNameFor] = useState<string | null>(null);
  const nameOpen = nameFor === entry.path;
  const [nested, setNested] = useState<"share" | "versions" | null>(null);
  const detailsVisible = wide ? panelOpen : sheetOpen;

  const media = useQuery({
    ...DetailsQueries.media(entry),
    enabled:
      kind.type === "video" ||
      kind.type === "audio" ||
      kind.type === "image" ||
      kind.type === "pdf" ||
      kind.type === "book",
  });
  // What the text preview loaded, read from its query without loading it again.
  const text = useQuery({
    queryKey: ["preview", previewUrl],
    queryFn: ({ signal }) => TextContent.load(previewUrl, signal),
    enabled: false,
  });
  // Small and quick: the file's dates, star, size and history count, for the meta line too.
  const info = useQuery(DetailsQueries.info(entry.path));
  const starred = useStarredPaths(true);
  const star = starControl([entry], starred, async (targets, add) => {
    try {
      for (const target of targets)
        await trpcClient.catalog.bookmark.mutate({
          path: target.path,
          starred: add,
        });
      toast.success(add ? "Added to Starred" : "Removed from Starred");
    } catch {
      toast.error(
        "The star was not changed, because Nimbus could not reach the server. Try again.",
      );
    }
    await queryClient.invalidateQueries({ queryKey: ["catalog"] });
  });
  const isStarred = starred.kind === "ready" && starred.paths.has(entry.path);

  const guard = () => {
    if (dirty) toast("Save or cancel your edits first.");
    return dirty;
  };
  const go = (target: FileEntry | undefined) => {
    if (target && !guard()) onNavigate(target);
  };
  const toggleDetails = () => {
    if (wide) setPanelOpen(!panelOpen);
    else setSheetFor(sheetOpen ? null : entry.path);
  };

  // Images either side load ahead, so a step to them shows them at once.
  useEffect(() => {
    const ahead = [previous, next].flatMap((neighbour) =>
      neighbour && FileKind.of(neighbour.name).type === "image"
        ? [neighbour]
        : [],
    );
    const images = ahead.map((neighbour) => {
      const image = new Image();
      image.decoding = "async";
      image.src = `/api/files/download?path=${encodeURIComponent(neighbour.path)}&preview=1`;
      return image;
    });
    return () => {
      for (const image of images) image.src = "";
    };
  }, [previous, next]);

  // A slide that brought this file in ends with the file in place, without moving it again.
  useLayoutEffect(() => {
    const element = track.current;
    if (!element) return;
    element.style.transition = "none";
    element.style.transform = "";
  }, [entry.path]);

  /** A touch drag of the stage: it follows the finger, then slides on or springs back. */
  const swipe = useRef<{
    id: number;
    x: number;
    dx: number;
    at: number;
  } | null>(null);
  const moveTrack = (dx: number, animate: boolean) => {
    const element = track.current;
    if (!element) return;
    element.style.transition = animate
      ? `transform ${SLIDE_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`
      : "none";
    element.style.transform = dx ? `translateX(${dx}px)` : "";
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse" || ownsKeys(event.target)) return;
    swipe.current = {
      id: event.pointerId,
      x: event.clientX,
      dx: 0,
      at: performance.now(),
    };
  };
  const onPointerMove = (event: PointerEvent) => {
    const start = swipe.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX - start.x;
    // Past either end, the stage gives a little and no more.
    const toward = dx < 0 ? next : previous;
    start.dx = toward ? dx : dx / 3;
    moveTrack(start.dx, false);
  };
  const endSwipe = (event: PointerEvent, cancelled: boolean) => {
    const start = swipe.current;
    if (!start || start.id !== event.pointerId) return;
    swipe.current = null;
    const width = stage.current?.clientWidth ?? 1;
    const fast =
      Math.abs(start.dx) / Math.max(1, performance.now() - start.at) > 0.5;
    const target = start.dx < 0 ? next : previous;
    if (
      cancelled ||
      !target ||
      (Math.abs(start.dx) < width * SWIPE_SHARE &&
        !(fast && Math.abs(start.dx) > 30)) ||
      guard()
    ) {
      moveTrack(0, true);
      return;
    }
    moveTrack(start.dx < 0 ? -width : width, true);
    window.setTimeout(() => onNavigate(target), SLIDE_MS);
  };

  const prefetchDetails = () => {
    if (!detailsVisible) DetailsQueries.prefetch(entry.path);
  };

  /** A drag of the sheet's bar: up opens it, down folds it; a tap toggles. */
  const sheetDrag = useRef<{ id: number; y: number; moved: boolean } | null>(
    null,
  );
  const onSheetDown = (event: PointerEvent) => {
    if (wide || event.pointerType === "mouse") return;
    sheetDrag.current = { id: event.pointerId, y: event.clientY, moved: false };
  };
  const onSheetMove = (event: PointerEvent) => {
    const drag = sheetDrag.current;
    const element = sheet.current;
    if (!drag || drag.id !== event.pointerId || !element) return;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dy) > 6) {
      drag.moved = true;
      if (dy < 0) prefetchDetails();
    }
    if (!drag.moved) return;
    const peek = element.offsetHeight - 76;
    const y = Math.max(0, Math.min(peek, (sheetOpen ? 0 : peek) + dy));
    element.style.transition = "none";
    element.style.transform = `translateY(${y}px)`;
  };
  const onSheetUp = (event: PointerEvent) => {
    const drag = sheetDrag.current;
    if (!drag || drag.id !== event.pointerId) return;
    sheetDrag.current = null;
    const element = sheet.current;
    if (element) {
      element.style.transition = "";
      element.style.transform = "";
    }
    if (!drag.moved) return;
    const dy = event.clientY - drag.y;
    const open = dy < -30 ? true : dy > 30 ? false : sheetOpen;
    setSheetFor(open ? entry.path : null);
  };

  const meta = FileFacts.metaLine(
    entry.name,
    entry.size ?? info.data?.size ?? null,
    media.data,
    text.data,
  );
  const counter =
    index >= 0 && entries.length > 1 ? (
      <>
        <span
          aria-hidden
          className="min-w-9 text-center text-xs tabular-nums text-muted-foreground max-md:text-sm max-md:font-semibold max-md:text-foreground"
        >
          {index + 1}/{entries.length}
        </span>
        <span className="sr-only">
          {index + 1} of {entries.length}
        </span>
      </>
    ) : null;
  const iconButton = "pointer-coarse:size-11";
  const download = (
    <Tooltip content="Download">
      <Button
        variant="ghost"
        size="icon"
        aria-label="Download"
        className={iconButton}
        render={<a href={url} download />}
      >
        <Download />
      </Button>
    </Tooltip>
  );
  const openInTab = kind.type === "pdf" && (
    <Tooltip content="Open in a new tab">
      <Button
        variant="ghost"
        size="icon"
        aria-label="Open in a new tab"
        className={iconButton}
        render={<a href={previewUrl} target="_blank" rel="noopener" />}
      >
        <ExternalLink />
      </Button>
    </Tooltip>
  );
  const starButton = (
    <Tooltip content={isStarred ? "Starred" : "Star"}>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Star"
        aria-pressed={isStarred}
        disabled={star.disabled}
        className={iconButton}
        onClick={star.run}
      >
        <Star
          className={cn(
            "transition-colors",
            isStarred && "fill-amber-400 text-amber-500",
          )}
        />
      </Button>
    </Tooltip>
  );
  const refreshDetails = () => {
    void queryClient.invalidateQueries({
      queryKey: DetailsQueries.sharing(entry.path).queryKey,
    });
    void queryClient.invalidateQueries({
      queryKey: DetailsQueries.activity(entry.path).queryKey,
    });
    void queryClient.invalidateQueries({
      queryKey: DetailsQueries.info(entry.path).queryKey,
    });
  };

  return (
    <Dialog
      open
      unsavedInput={dirty}
      onOpenChange={(open) => {
        if (open) return;
        if (dirty) setConfirmDiscard(true);
        else onClose();
      }}
    >
      <DialogContent
        ref={panel}
        // The panel, not the first control inside: a video's would keep the arrow keys that
        // step between files.
        initialFocus={panel}
        showCloseButton={false}
        // Clipped, like the stage: the folded sheet below makes it scrollable otherwise.
        className="flex h-dvh w-full max-w-none overflow-clip rounded-none border-0 bg-background p-0 shadow-none md:max-w-none"
        onKeyDown={(event) => {
          if (event.defaultPrevented || ownsKeys(event.target)) return;
          if (
            (event.key === "i" || event.key === "I") &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey
          ) {
            event.preventDefault();
            toggleDetails();
            return;
          }
          const target =
            event.key === "ArrowLeft"
              ? previous
              : event.key === "ArrowRight"
                ? next
                : undefined;
          if (!target) return;
          event.preventDefault();
          go(target);
        }}
      >
        <div className="flex min-w-0 flex-1 flex-col max-md:pb-[76px]">
          <header className="flex min-h-14 shrink-0 items-center gap-0.5 border-b bg-card px-2 py-1.5 max-md:min-h-13 max-md:justify-between max-md:px-1">
            {/* No tooltip: one opening as focus returns here would take the next Escape, which
                must reach the preview. */}
            <DialogClose
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close"
                  className={iconButton}
                >
                  <X />
                </Button>
              }
            />
            {/* reach: the sheet's bar shows the name where the top bar has no room */}
            <DialogTitle className="min-w-0 flex-1 max-md:sr-only">
              <button
                type="button"
                aria-expanded={
                  entry.name.length > LONG_NAME ? nameOpen : undefined
                }
                onClick={() => {
                  if (entry.name.length > LONG_NAME)
                    setNameFor(nameOpen ? null : entry.path);
                }}
                className={cn(
                  "flex min-h-11 w-full min-w-0 items-center rounded-lg px-2 text-left text-[15px] font-semibold leading-5 outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]",
                  entry.name.length > LONG_NAME
                    ? "cursor-pointer hover:bg-accent"
                    : "cursor-default",
                )}
              >
                {nameOpen ? (
                  <span className="min-w-0 py-1 break-words [overflow-wrap:anywhere]">
                    {entry.name}
                  </span>
                ) : (
                  <FileName name={entry.name} />
                )}
              </button>
            </DialogTitle>
            {entries.length > 1 && (
              <div className="flex items-center">
                <Tooltip content="Previous file" shortcut="←">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Previous file"
                    disabled={!previous}
                    className={iconButton}
                    onClick={() => go(previous)}
                  >
                    <ChevronLeft />
                  </Button>
                </Tooltip>
                {counter}
                <Tooltip content="Next file" shortcut="→">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Next file"
                    disabled={!next}
                    className={iconButton}
                    onClick={() => go(next)}
                  >
                    {/* A mirrored ChevronLeft: sharing ChevronRight with Settings
                        makes the bundler split a chunk off every Settings page. */}
                    <ChevronLeft className="-scale-x-100" />
                  </Button>
                </Tooltip>
              </div>
            )}
            <span
              aria-hidden
              className="mx-1.5 h-5 w-px bg-border max-md:hidden"
            />
            {/* reach: the sheet's bar offers Download, Open in a new tab and Star */}
            <div className="flex gap-0.5 max-md:hidden">
              {download}
              {openInTab}
              {starButton}
            </div>
            <Tooltip content="Details" shortcut="I">
              <Button
                variant="ghost"
                size="icon"
                aria-label="Details panel"
                aria-pressed={panelOpen}
                aria-keyshortcuts="i"
                // reach: the sheet's bar and its chevron open the details
                className={cn("max-md:hidden", panelOpen && "bg-accent")}
                onPointerEnter={prefetchDetails}
                onFocus={prefetchDetails}
                onClick={() => setPanelOpen(!panelOpen)}
              >
                <Info />
              </Button>
            </Tooltip>
          </header>
          <div
            ref={stage}
            role="group"
            aria-roledescription="carousel"
            // Clipped, not hidden: a hidden overflow still scrolls to show a control focused
            // while the dialog opens, and the neighbours beside the file make it scrollable.
            className="relative min-h-0 flex-1 touch-pan-y overflow-clip bg-muted/60"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={(event) => endSwipe(event, false)}
            onPointerCancel={(event) => endSwipe(event, true)}
          >
            <div ref={track} className="absolute inset-0">
              {/* First in the track, so the current file's stage comes before its neighbours'. */}
              <div className="absolute inset-0 flex p-4 max-md:p-2">
                <FilePreview
                  key={entry.path}
                  name={entry.name}
                  url={previewUrl}
                  audio={
                    kind.type === "audio" ? (
                      <AudioPreview
                        key={audioVersion(entry)}
                        url={previewUrl}
                        entry={entry}
                        media={
                          media.data?.kind === "audio" ? media.data : undefined
                        }
                      />
                    ) : undefined
                  }
                  book={
                    kind.type === "book"
                      ? {
                          kind: "drive",
                          path: entry.path,
                          facts:
                            media.data?.kind === "book"
                              ? media.data
                              : media.isPending
                                ? undefined
                                : {
                                    title: null,
                                    author: null,
                                    // Unread: a Kindle book loads only once asked.
                                    protection:
                                      kind.format === "epub"
                                        ? "none"
                                        : "unknown",
                                  },
                          cover:
                            media.data?.kind === "book" &&
                            media.data.cover &&
                            hasThumbnail(entry)
                              ? thumbnailSrc(entry)
                              : undefined,
                        }
                      : undefined
                  }
                  editPath={
                    entry.permission === "read" ? undefined : entry.path
                  }
                  onDirtyChange={setDirty}
                  poster={hasThumbnail(entry) ? thumbnailSrc(entry) : undefined}
                  stage="fill"
                />
              </div>
              <Neighbour entry={previous} side="previous" />
              <Neighbour entry={next} side="next" />
            </div>
          </div>
        </div>
        {/* On a phone, the media dims while the sheet is up; a tap there folds it. */}
        <div
          aria-hidden
          onClick={() => setSheetFor(null)}
          className={cn(
            // reach: the panel beside the media dims nothing; the info button closes it
            "absolute inset-0 z-[5] bg-black/40 transition-opacity duration-300 md:hidden",
            sheetOpen ? "opacity-100" : "pointer-events-none opacity-0",
          )}
        />
        <aside
          ref={sheet}
          aria-label="File details"
          inert={wide ? !panelOpen : undefined}
          className={cn(
            // A phone: a sheet whose top bar shows while folded.
            "absolute inset-x-0 bottom-0 z-10 flex max-h-[82%] flex-col rounded-t-2xl border-t bg-card shadow-[0_-10px_30px_-12px_rgb(0_0_0/0.3)] transition-transform duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]",
            !sheetOpen && "max-md:translate-y-[calc(100%-76px)]",
            // Wider: a panel beside the media that slides open.
            "md:static md:z-auto md:max-h-none md:translate-y-0 md:overflow-hidden md:rounded-none md:border-t-0 md:shadow-none md:transition-[width,border-color] md:duration-200",
            panelOpen
              ? "md:w-80 md:border-l"
              : "md:w-0 md:border-l md:border-l-transparent",
          )}
        >
          <div className="flex min-h-0 flex-1 flex-col md:h-full md:w-80">
            <div
              // reach: the top bar has these actions, and the info button the details
              className="relative flex h-[76px] shrink-0 items-center gap-1 px-3 pt-2 md:hidden"
              onPointerDown={onSheetDown}
              onPointerMove={onSheetMove}
              onPointerUp={onSheetUp}
              onPointerCancel={onSheetUp}
            >
              <span
                aria-hidden
                className="absolute left-1/2 top-1.5 h-1 w-9 -translate-x-1/2 rounded-full bg-input"
              />
              <button
                type="button"
                aria-expanded={sheetOpen}
                onPointerDown={prefetchDetails}
                onClick={() => setSheetFor(sheetOpen ? null : entry.path)}
                className="grid min-h-11 min-w-0 flex-1 touch-none content-center gap-0.5 rounded-lg px-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]"
              >
                <span className="flex min-w-0 text-sm font-semibold leading-5">
                  <FileName name={entry.name} />
                </span>
                <span className="truncate text-xs leading-[18px] tabular-nums text-muted-foreground">
                  {meta}
                </span>
              </button>
              {download}
              {openInTab}
              {starButton}
              <Button
                variant="ghost"
                size="icon"
                aria-label={sheetOpen ? "Fewer details" : "More details"}
                aria-expanded={sheetOpen}
                className={iconButton}
                onPointerDown={prefetchDetails}
                onClick={() => setSheetFor(sheetOpen ? null : entry.path)}
              >
                <ChevronUp
                  className={cn(
                    "transition-transform",
                    sheetOpen && "rotate-180",
                  )}
                />
              </Button>
            </div>
            <div
              inert={!wide && !sheetOpen ? true : undefined}
              className={cn(
                "grid min-h-0 content-start gap-3.5 px-3 pb-6 md:overflow-y-auto md:px-4 md:py-4",
                sheetOpen
                  ? "overflow-y-auto overscroll-contain"
                  : "overflow-hidden",
              )}
            >
              <p className="truncate text-xs tabular-nums text-muted-foreground max-md:hidden">
                {meta}
              </p>
              <DetailsSections
                key={entry.path}
                entry={entry}
                info={info.data}
                media={media.data}
                text={text.data}
                visible={detailsVisible}
                onShare={() => setNested("share")}
                onVersions={() => setNested("versions")}
                onLeave={onClose}
              />
            </div>
          </div>
        </aside>
        {nested === "share" && (
          <SharingDialog
            entry={entry}
            onClose={() => {
              setNested(null);
              refreshDetails();
            }}
          />
        )}
        {nested === "versions" && (
          <VersionsDialog
            entry={entry}
            onClose={() => {
              setNested(null);
              refreshDetails();
            }}
          />
        )}
        <AlertDialog
          open={confirmDiscard}
          onOpenChange={(open) => {
            if (!open) setConfirmDiscard(false);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="text-balance">
                Discard your edits?
              </AlertDialogTitle>
              <AlertDialogDescription>
                Your changes to {entry.name} have not been saved. The file
                itself is unchanged.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep editing</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onClose}>
                Discard edits
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
