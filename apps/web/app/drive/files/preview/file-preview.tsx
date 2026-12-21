import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { lazyComponent } from "@/components/lazy-component";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { FileKind } from "@/lib/file-kind";
import { THUMBNAIL_SIZE } from "@/lib/thumbnail-kind";
import { cn } from "@/lib/utils";
import type { EditBase } from "./text-editor";
import type { BookSource } from "./book-preview";
import { PreviewShape, TextFrameLoading } from "./preview-shape";
import { TEXT_LIMIT, TextContent } from "./text-content";

export type FilePreviewProps = {
  name: string;
  /** Inline preview URL; it serves text as text/plain under a sandbox CSP. */
  url: string;
  /** Present when the viewer may write this file. */
  editPath?: string;
  /** The signed-in drive can show a player with the indexed duration. */
  audio?: ReactNode;
  /**
   * An EPUB's title, author and cover from the server, and where the reader's place is kept.
   * Without it, the book shows its file name and its place is not saved.
   */
  book?: BookSource;
  /** Reports whether unsaved edits exist, so the dialog can guard closing. */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * The file's thumbnail, drawn in the media's own proportions: shown in the media's place, at
   * the size the media will have, until the media can show itself.
   */
  poster?: string;
  /**
   * `fixed`: the stage has its own height. `fill`: it fills its container, whose size the
   * full-window viewer fixes. `page`: it fills its container too, as on a public link's page,
   * which offers a PDF in a new tab below it, as `fixed` does.
   */
  stage?: "fixed" | "fill" | "page";
};

export function Unavailable({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center rounded-md bg-muted p-6">
      <p className="max-w-sm text-pretty text-center text-sm text-muted-foreground">
        {children}
      </p>
    </div>
  );
}

const loading = <TextFrameLoading />;

const unknownBook: BookSource = { kind: "unknown" };
// Its own chunk: it brings the account's reading place and the reader. Until it arrives, its
// card's empty frame holds the card's place.
const BookPreview = lazyComponent(
  () => import("./book-preview"),
  <div className="min-h-0 flex-1 rounded-md border bg-card" />,
);
/** A view's code loading inside the text frame, which it fills. */
const inFrame = (
  <Skeleton
    aria-label="Loading preview"
    className="size-full rounded-none motion-reduce:animate-none"
  />
);

const pdfLoading = (
  <Skeleton aria-label="Loading preview" className="min-h-0 w-full flex-1" />
);

const VideoPreview = lazyComponent(() => import("./video-preview"), pdfLoading);
const MarkdownView = lazyComponent(() => import("./markdown-view"), inFrame);
const CodeView = lazyComponent(() => import("./code-view"), inFrame);
const TableView = lazyComponent(() => import("./table-view"), inFrame);
const FontView = lazyComponent(
  () => import("./font-view"),
  <Skeleton aria-label="Loading preview" className={PreviewShape.frame} />,
);
const TextEditor = lazyComponent(() => import("./text-editor"), loading);
const DocxView = lazyComponent(() => import("./docx-view"), pdfLoading);
// One chunk for all three: archives and databases that are not what they are named show as
// bytes, and more chunks would split the modules they share with this one into more startup
// cohorts.
const inspectViews = () => import("./archive-view");
const ArchiveView = lazyComponent(inspectViews, loading);
const BinaryView = lazyComponent(
  async () => ({ default: (await inspectViews()).BinaryView }),
  loading,
);
const DatabaseView = lazyComponent(
  async () => ({ default: (await inspectViews()).DatabaseView }),
  loading,
);
const SheetView = lazyComponent(() => import("./sheet-view"), pdfLoading);
const OutlineView = lazyComponent(() => import("./outline-view"), pdfLoading);
const PdfPagesView = lazyComponent(
  () => import("./pdf-pages-view"),
  pdfLoading,
);

/**
 * The stage filling a box whose size its container fixes, as the full-window viewer does. Here,
 * not in PreviewShape, which the file browser loads at startup.
 */
const fillStage = "flex size-full min-w-0 flex-col gap-2";

/** The preview in its stage, which has the same size whatever the file and however it loads. */
export default function FilePreview(props: FilePreviewProps) {
  const kind = FileKind.of(props.name);
  return (
    <div
      data-preview-stage
      className={
        props.stage === "fill" || props.stage === "page"
          ? fillStage
          : PreviewShape.stage
      }
    >
      <StageContent {...props} kind={kind} />
    </div>
  );
}

function StageContent(props: FilePreviewProps & { kind: FileKind }) {
  const { kind, name, url, editPath, onDirtyChange, poster, stage } = props;
  const [failed, setFailed] = useState(false);
  if (FileKind.isText(kind) || kind.type === "unknown")
    return (
      <TextPreview
        kind={kind}
        url={url}
        editPath={editPath}
        onDirtyChange={onDirtyChange}
        notText={<StageContent {...props} kind={FileKind.notText} />}
      />
    );
  if (failed)
    return (
      <Unavailable>
        Your browser cannot display this file. Download it to open it on your
        device.
      </Unavailable>
    );
  // Native elements keep browser zoom, playback, captions and accessibility.
  switch (kind.type) {
    case "image":
      return (
        <ImagePreview
          name={name}
          url={url}
          poster={poster}
          onError={() => setFailed(true)}
        />
      );
    case "video":
      return <VideoPreview key={url} url={url} poster={poster} native />;
    case "audio":
      if (props.audio) return props.audio;
      return (
        <div className="flex min-h-0 flex-1 items-center rounded-md bg-muted p-4">
          <audio
            controls
            preload="metadata"
            src={url}
            onError={() => setFailed(true)}
            className="w-full"
          />
        </div>
      );
    case "font":
      return <FontView name={name} url={url} />;
    case "book":
      return (
        <BookPreview
          key={url}
          name={name}
          url={url}
          format={kind.format}
          book={props.book ?? unknownBook}
        />
      );
    case "pdf":
      // The full-window viewer offers Open in new tab among its own actions.
      return <PdfPreview name={name} url={url} tabLink={stage !== "fill"} />;
    case "office":
      switch (kind.format) {
        case "docx":
          return <DocxView name={name} url={url} />;
        case "xlsx":
        case "xlsm":
        case "ods":
        case "xls":
          return <SheetView url={url} />;
        case "pptx":
        case "odp":
        case "odt":
        case "rtf":
        case "doc":
        case "ppt":
          return <OutlineView url={url} format={kind.format} />;
      }
    case "archive":
      return <ArchiveView url={url} />;
    case "binary":
      return <BinaryView url={url} />;
    case "database":
      return <DatabaseView url={url} />;
    case "unplayable":
      if (kind.media === "video" && !/\.swf$/i.test(name))
        return (
          <VideoPreview key={url} url={url} poster={poster} native={false} />
        );
      return <BinaryView url={url} poster={poster} media={kind.media} />;
    case "other":
    default:
      return (
        <Unavailable>
          A preview is not available for this file type. Download it to open it
          on your device.
        </Unavailable>
      );
  }
}

/**
 * How an image fits the stage: enlarged to fill it, or at its own size when smaller than a
 * thumbnail. A thumbnail is never larger than its image, so one this small is the image's own
 * size, and the thumbnail and the image so fit alike.
 */
type Fit = "object-scale-down" | "object-contain";
const fit = (image: HTMLImageElement): Fit =>
  Math.max(image.naturalWidth, image.naturalHeight) < THUMBNAIL_SIZE
    ? "object-scale-down"
    : "object-contain";

/**
 * The original bytes, as the browser decodes them natively, shown once decoded. Until then its
 * thumbnail stands in, fit as the image will be, so the picture only sharpens.
 */
function ImagePreview({
  name,
  url,
  poster,
  onError,
}: {
  name: string;
  url: string;
  poster: string | undefined;
  onError: () => void;
}) {
  const [posterFit, setPosterFit] = useState<Fit | null>(null);
  const [imageFit, setImageFit] = useState<Fit | null>(null);
  // Shown decoded, so the thumbnail never gives way to an empty frame.
  const reveal = useCallback((image: HTMLImageElement) => {
    const show = () => setImageFit(fit(image));
    image.decode().then(show, show);
  }, []);
  // An image in the page the server sent can load before this code runs, so its load event
  // has passed.
  const loaded = useCallback(
    (image: HTMLImageElement | null) => {
      if (image?.complete && image.naturalWidth > 0) reveal(image);
    },
    [reveal],
  );
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden rounded-md bg-muted">
      {poster !== undefined && imageFit === null && (
        <img
          src={poster}
          alt=""
          aria-hidden
          decoding="async"
          draggable={false}
          onLoad={(event) => setPosterFit(fit(event.currentTarget))}
          className={cn("absolute inset-0 size-full", posterFit ?? "invisible")}
        />
      )}
      <img
        ref={loaded}
        src={url}
        alt={name}
        decoding="async"
        onLoad={(event) => reveal(event.currentTarget)}
        onError={onError}
        className={cn("absolute inset-0 size-full", imageFit ?? "invisible")}
      />
    </div>
  );
}

const subscribe = () => () => {};

/**
 * The browser's own PDF viewer where it can show one in a frame, which keeps its search, zoom
 * and text selection. Elsewhere, such as Chrome on Android, a framed PDF becomes a download
 * prompt, so the server renders the pages instead. Unknown in markup rendered by the server.
 */
const usePdfViewer = () =>
  useSyncExternalStore(
    subscribe,
    () => (navigator.pdfViewerEnabled ? "native" : "pages"),
    () => "unknown",
  );

function PdfPreview({
  name,
  url,
  tabLink,
}: {
  name: string;
  url: string;
  /** Whether to offer the PDF in a new tab below it. */
  tabLink: boolean;
}) {
  const viewer = usePdfViewer();
  return (
    <>
      {viewer === "native" ? (
        <iframe
          title={`Preview of ${name}`}
          src={url}
          className="min-h-0 w-full flex-1 rounded-md border bg-muted"
        />
      ) : viewer === "pages" ? (
        <PdfPagesView name={name} url={url} />
      ) : (
        pdfLoading
      )}
      {tabLink && (
        <a
          href={url}
          target="_blank"
          rel="noopener"
          className="shrink-0 self-start font-medium text-primary underline-offset-4 hover:underline"
        >
          Open in a new tab
        </a>
      )}
    </>
  );
}

type TextMode =
  | { type: "view" }
  | { type: "source" }
  | { type: "edit"; base: EditBase };

function TextPreview({
  kind,
  url,
  editPath,
  onDirtyChange,
  notText,
}: {
  kind: FileKind;
  url: string;
  editPath?: string;
  onDirtyChange?: (dirty: boolean) => void;
  /** What shows for a file whose name says nothing when the server finds it is not text. */
  notText: ReactNode;
}) {
  const queryClient = useQueryClient();
  const queryKey = ["preview", url];
  const [mode, setMode] = useState<TextMode>({ type: "view" });
  // Leaving the editor unmounts the button that closed it, so focus returns to Edit.
  const refocusEdit = useRef(false);
  const leaveEditor = () => {
    onDirtyChange?.(false);
    refocusEdit.current = true;
    setMode({ type: "view" });
  };
  const content = useQuery({
    queryKey,
    queryFn: ({ signal }) => TextContent.load(url, signal, kind),
    staleTime: 0,
    gcTime: 0,
    // The editor works from the text it started with; refetches would only be discarded.
    enabled: mode.type !== "edit",
  });
  // Rendered before the query's state: a failed refetch or a file that grew must not unmount
  // the editor and lose the draft.
  if (mode.type === "edit" && editPath !== undefined)
    return (
      <TextEditor
        path={editPath}
        base={mode.base}
        language={kind.type === "code" ? kind.language : undefined}
        onDirtyChange={onDirtyChange}
        onSaved={({ text, etag, size }) =>
          queryClient.setQueryData<TextContent>(queryKey, {
            type: "text",
            text,
            size,
            truncated: false,
            encoding: "utf-8",
            etag,
          })
        }
        onClose={leaveEditor}
        onDiscard={() => {
          void queryClient.invalidateQueries({ queryKey, exact: true });
          leaveEditor();
        }}
      />
    );
  if (content.isPending) return loading;
  if (content.isError)
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded-md bg-muted p-6">
        <p role="alert" className="max-w-sm text-pretty text-center text-sm">
          {content.error.message}
        </p>
      </div>
    );
  const data = content.data;
  if (data.type === "not-text") return notText;
  if (data.type === "binary")
    return (
      <Unavailable>
        This file contains binary data and cannot be shown as text. Download it
        to open it on your device.
      </Unavailable>
    );
  const editBase =
    editPath !== undefined &&
    !data.truncated &&
    data.encoding === "utf-8" &&
    data.etag !== null
      ? { text: data.text, etag: data.etag }
      : null;
  const empty = data.text === "";
  const view = empty ? (
    <p className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
      This file is empty
    </p>
  ) : kind.type === "markdown" && mode.type === "view" ? (
    <MarkdownView text={data.text} />
  ) : kind.type === "table" && mode.type === "view" ? (
    <TableView text={data.text} delimiter={kind.delimiter} />
  ) : kind.type === "code" ? (
    <CodeView
      text={data.text}
      language={data.encoding === "binary-plist" ? "xml" : kind.language}
    />
  ) : kind.type === "dos-text" ? (
    // Unwrapped, with lines close enough for box-drawing characters to join.
    <pre className="m-0 w-max min-w-full p-4 font-mono text-sm leading-[1.15] whitespace-pre">
      {data.text}
    </pre>
  ) : (
    <pre className="whitespace-pre-wrap break-words p-4 font-mono text-sm">
      {data.text}
    </pre>
  );
  const hasRendered =
    !empty && (kind.type === "markdown" || kind.type === "table");
  return (
    <>
      <div className={PreviewShape.frame} data-preview-scroll>
        {view}
      </div>
      <div className={PreviewShape.actions}>
        {data.truncated && (
          <p className="text-pretty">
            Showing the first {TEXT_LIMIT / 1024 / 1024} MB. Download the file
            to see all of it.
            {editPath !== undefined &&
              ` Files up to ${TEXT_LIMIT / 1024 / 1024} MB can be edited here.`}
          </p>
        )}
        {data.encoding === "other" && (
          <p className="text-pretty">
            This file is not UTF-8 text, so some characters show as �. It can’t
            be edited here, because saving would change those characters.
          </p>
        )}
        <div className="ml-auto flex gap-2">
          {hasRendered && (
            <Button
              variant="ghost"
              size="compact"
              onClick={() =>
                setMode({ type: mode.type === "source" ? "view" : "source" })
              }
            >
              {mode.type === "source" ? "Show formatted" : "Show source"}
            </Button>
          )}
          {editBase && (
            <Button
              ref={(button) => {
                if (!button || !refocusEdit.current) return;
                refocusEdit.current = false;
                button.focus();
              }}
              variant="tertiary"
              size="compact"
              onClick={() => setMode({ type: "edit", base: editBase })}
            >
              Edit
            </Button>
          )}
        </div>
      </div>
    </>
  );
}
