import { ChevronLeft, List, Maximize2, Minimize2, Type, X } from "lucide-react";
import { EPUB, type Book, type TocItem } from "foliate-js/epub.js";
import type { KindleBook } from "foliate-js/mobi.js";
import { View } from "foliate-js/view.js";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Device } from "@/lib/device";
import type { BookFormat } from "@/lib/file-kind";
import { cn } from "@/lib/utils";
import { BookArchive, BookUnreadable } from "./book-archive";
import { BookMarkup, type BookLinks } from "./book-markup";
import {
  ReaderSettings,
  useReaderSettings,
  type PageTheme,
} from "./reader-settings";
import type { ReadingPlace } from "./use-reading";

export type ReaderSheet = "contents" | "settings";

/** How the book is doing, for the cover beside it. */
export type ReaderState =
  | { kind: "opening" }
  /** Fetched and checked, and decoded only once the viewer asks to read it. */
  | { kind: "waiting" }
  | { kind: "ready"; contents: boolean; cover: string | null }
  | { kind: "failed"; message: string }
  /** A Kindle book whose text is encrypted, which is never decrypted or shown. */
  | { kind: "protected" }
  /**
   * A Kindle book larger than the reader opens: its file past the `limit` bytes it loads whole,
   * or its MOBI 6 text past the `limit` bytes it decodes.
   */
  | { kind: "too-large"; part: "file" | "text"; limit: number };

export type BookReaderProps = {
  url: string;
  /**
   * The book's version as the page read its facts, or null: the first request names it, so a
   * book replaced since fails before a view-only link counts a view.
   */
  version: string | null;
  name: string;
  format: BookFormat;
  /** `cover`: the book is fetched hidden behind its cover, ready to open. */
  mode: "cover" | "reading";
  /**
   * Whether the viewer asked to read the book or see its contents. Until then the book is only
   * fetched and checked, never decoded, so a preview merely visited costs no decoding.
   */
  requested: boolean;
  full: boolean;
  sheet: ReaderSheet | null;
  /** The CFI to open at, or null for the start of the text. */
  opened: string | null;
  /** A problem saving the reader's place, or "". */
  message: string;
  onSheet: (sheet: ReaderSheet | null) => void;
  onStart: () => void;
  onStop: () => void;
  onFull: (full: boolean) => void;
  onMove: (place: ReadingPlace) => void;
  onState: (state: ReaderState) => void;
};

/** Keys editable or adjustable controls keep, such as the position slider's arrows. */
const ownsKeys = (target: EventTarget | null) =>
  target instanceof Element &&
  ((target instanceof HTMLElement && target.isContentEditable) ||
    target.closest("input, textarea, select, [role=slider]") !== null);

/** A sheet of the reader's, whose own keys, such as Escape, stay with it. */
const inSheet = (target: EventTarget | null) =>
  target instanceof Element && target.closest("[data-book-sheet]") !== null;

/** A share of the page's width that turns the page when tapped, at either edge. */
const EDGE = 0.3;

const errorMessage = (error: unknown) =>
  error instanceof BookUnreadable
    ? error.message
    : error instanceof Error && error.name === "DecodeLimitError"
      ? "This book holds more than the reader decodes here, so it may be damaged. Download it to read it in a book app."
      : "This book could not be opened: it may be damaged or in a form the reader does not support.";

/** The book's own styles, overridden for the chosen size and page colors. */
function bookStyles(
  size: number,
  colors: { ink: string; line: string; link: string; dark: boolean },
) {
  return `
    html { color-scheme: ${colors.dark ? "dark" : "light"}; font-size: ${size}% !important; }
    html, body { background: transparent !important; color: ${colors.ink} !important; }
    body *:not(a):not(img):not(svg):not(image) { color: inherit !important; background-color: transparent !important; border-color: ${colors.line} !important; }
    a:any-link, [data-book-href] { color: ${colors.link} !important; }
    p, li, blockquote, dd { line-height: 1.55; hyphens: auto; -webkit-hyphens: auto; widows: 2; orphans: 2; }
    ${colors.dark ? "img { filter: brightness(.9); }" : ""}
  `;
}

/** A book Foliate opened, with what its pages are cleaned by. */
type OpenedBook = {
  book: Book | KindleBook;
  /** Pages shown empty, whatever the book holds there. */
  emptied: ReadonlySet<string>;
  links: BookLinks;
};

/**
 * A book fetched and checked: `decode` opens it with Foliate, unless a part of it fetching could
 * not check says it is copy-protected, and `close` releases it.
 */
type Fetched = {
  decode: (
    signal: AbortSignal,
  ) => Promise<
    OpenedBook | Extract<ReaderState, { kind: "protected" | "too-large" }>
  >;
  close: () => Promise<void>;
};

type Fetching =
  | { type: "fetched"; fetched: Fetched }
  | { type: "protected" }
  | { type: "too-large"; limit: number }
  | { type: "unreadable"; message: string };

/**
 * The book at `url`, fetched as far as its first request, which a view-only link counts, and
 * checked: an EPUB's directory from byte ranges, or a Kindle book read whole, whose reader loads
 * only for MOBI and AZW3 files. Nothing in it is decoded until `decode`.
 */
async function fetchBook(
  format: BookFormat,
  url: string,
  version: string | null,
  signal: AbortSignal,
): Promise<Fetching> {
  if (format === "epub") {
    const archive = await BookArchive.open(url, signal, version);
    return {
      type: "fetched",
      fetched: {
        decode: async () => {
          const book = await new EPUB(archive).init();
          const emptied = BookMarkup.prepare(book);
          const { resources } = book;
          const pages = new Set(
            resources.spine.flatMap(
              ({ idref }) => resources.getItemByID(idref)?.href ?? [],
            ),
          );
          return { book, emptied, links: { kind: "epub", pages } };
        },
        close: () => archive.close(),
      },
    };
  }
  const { KindleFile } = await import("./kindle-file");
  const file = await KindleFile.open(url, signal, version);
  if (file.type !== "ready") return file;
  return {
    type: "fetched",
    fetched: {
      decode: async (decoding) => {
        const decoded = await KindleFile.decode(file.book, decoding);
        if (decoded.type === "protected") return { kind: "protected" };
        if (decoded.type === "too-large")
          return { kind: "too-large", part: "text", limit: decoded.limit };
        return {
          book: decoded.book,
          emptied: new Set(),
          links: { kind: "kindle" },
        };
      },
      close: () => Promise.resolve(),
    },
  };
}

/**
 * A book read in place, Foliate drawing its pages in frames that run no scripts. A bar under
 * the page stops reading, opens the contents and settings, turns pages, shows where the reader
 * is and goes full screen, where the bars float over the page until a tap in its middle.
 */
export default function BookReader(props: BookReaderProps) {
  const { url, version, format, mode, full, sheet } = props;
  const host = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const [view, setView] = useState<View | null>(null);
  /** The book's contents, or null until it is decoded. */
  const [toc, setToc] = useState<readonly TocItem[] | null>(null);
  const [where, setWhere] = useState<{
    fraction: number;
    chapter: string | null;
    href: string | null;
  } | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [settings, setSettings] = useReaderSettings();
  const [bars, setBars] = useState(true);
  const wide = !Device.useNarrow();
  // Event handlers attached to the book's frames read the latest props.
  const latest = useRef(props);
  const barsRef = useRef(bars);
  const settingsRef = useRef(settings);
  useLayoutEffect(() => {
    latest.current = props;
    barsRef.current = bars;
    settingsRef.current = settings;
  });

  // Foliate ignores a jump made while a page still turns, so a jump waits for the last turn.
  // Turns themselves go at once: a turn made during another is dropped, as Foliate means.
  const turning = useRef<Promise<unknown>>(Promise.resolve());
  const jump = (to: (reader: View) => Promise<unknown>) => {
    if (!view) return;
    const done = turning.current.then(() => to(view));
    turning.current = done.catch(() => undefined);
  };
  const turn = (direction: "left" | "right") => {
    if (!view) return;
    turning.current = Promise.resolve(
      direction === "left" ? view.goLeft() : view.goRight(),
    ).catch(() => undefined);
    if (latest.current.full) setBars(false);
  };
  // Bars show again whenever full screen starts or ends.
  const fullscreen = (next: boolean) => {
    setBars(true);
    props.onFull(next);
  };
  const fullRef = useRef(fullscreen);
  const turnRef = useRef(turn);
  useLayoutEffect(() => {
    turnRef.current = turn;
    fullRef.current = fullscreen;
  });

  /** The reader's keys: pages, and Escape to leave full screen, then to stop reading. */
  const onKey = useRef((event: KeyboardEvent) => {
    const current = latest.current;
    if (current.mode !== "reading" || current.sheet !== null) return;
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    )
      return;
    if (inSheet(event.target) || ownsKeys(event.target)) return;
    switch (event.key) {
      case "Escape":
        if (current.full) fullRef.current(false);
        else current.onStop();
        break;
      case "ArrowLeft":
      case "PageUp":
        turnRef.current("left");
        break;
      case "ArrowRight":
      case "PageDown":
      case " ":
        turnRef.current("right");
        break;
      default:
        return;
    }
    // Before the preview sees them: its arrows change files, and its Escape closes it.
    event.preventDefault();
    event.stopPropagation();
  });

  useEffect(() => {
    if (mode !== "reading") return;
    const listener = onKey.current;
    window.addEventListener("keydown", listener, { capture: true });
    return () =>
      window.removeEventListener("keydown", listener, { capture: true });
  }, [mode]);

  // The book, fetched and waiting, decodes once the viewer asks for it.
  const wake = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (props.requested) wake.current?.();
  }, [props.requested]);

  // Fetch the book once per address, and decode it once asked; closing it stops either, and
  // releases its frames, ranges and resources.
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    let closed = false;
    let fetched: Fetched | null = null;
    let opened: OpenedBook | null = null;
    let reader: View | null = null;
    let cover: string | null = null;
    latest.current.onState({ kind: "opening" });
    const clean = (event: Event) => {
      if (!(event instanceof CustomEvent) || !opened) return;
      const { emptied, links } = opened;
      const detail: unknown = event.detail;
      if (
        typeof detail !== "object" ||
        detail === null ||
        !("type" in detail) ||
        !("name" in detail) ||
        typeof detail.name !== "string" ||
        !("data" in detail)
      )
        return;
      const { name } = detail;
      const type =
        typeof detail.type === "string"
          ? BookMarkup.mediaType(detail.type)
          : "";
      if (!BookMarkup.cleaned.has(type)) {
        // A Kindle flow is always text: one of no type the reader cleans shows nothing.
        if (links.kind === "kindle" && detail.name.startsWith("kindle:flow:"))
          Object.assign(detail, { data: "", type: "text/plain" });
        return;
      }
      const data = emptied.has(detail.name)
        ? Promise.resolve(BookMarkup.blank)
        : Promise.resolve(detail.data).then((text) =>
            typeof text === "string"
              ? BookMarkup.transform(text, type, links, name)
              : "",
          );
      Object.assign(detail, { data, type });
    };
    const onRelocate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = relocation(event.detail);
      const fraction = detail.fraction;
      setWhere({ fraction, chapter: detail.chapter, href: detail.href });
      if (detail.cfi && latest.current.mode === "reading")
        latest.current.onMove({
          location: detail.cfi,
          fraction,
          chapter: detail.chapter,
        });
    };
    const onLoad = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (typeof detail !== "object" || detail === null || !("doc" in detail))
        return;
      const book = detail.doc;
      if (!isDocument(book)) return;
      book.addEventListener("keydown", (key) => onKey.current(key));
      book.addEventListener("click", (click) => {
        // Foliate takes clicks on the book's own links first.
        if (click.defaultPrevented || !book.getSelection()?.isCollapsed) return;
        const frame = book.defaultView?.frameElement;
        const area = host.current?.getBoundingClientRect();
        if (!frame || !area) return;
        const at =
          (frame.getBoundingClientRect().left + click.clientX - area.left) /
          area.width;
        const paged = settingsRef.current.layout === "paginated";
        if (paged && at < EDGE) turnRef.current("left");
        else if (paged && at > 1 - EDGE) turnRef.current("right");
        else if (latest.current.full) setBars(!barsRef.current);
      });
    };
    // Links out of the book are never followed or opened.
    const onExternal = (event: Event) => event.preventDefault();
    void (async () => {
      const fetching = await fetchBook(format, url, version, controller.signal);
      if (fetching.type === "fetched") {
        // Closed meanwhile: its cleanup had nothing to release yet.
        if (closed) await fetching.fetched.close();
        else fetched = fetching.fetched;
      }
      if (closed) return;
      if (fetching.type === "protected" || fetching.type === "too-large") {
        latest.current.onState(
          fetching.type === "protected"
            ? { kind: "protected" }
            : { kind: "too-large", part: "file", limit: fetching.limit },
        );
        return;
      }
      if (fetching.type === "unreadable")
        throw new BookUnreadable(fetching.message);
      if (!latest.current.requested) {
        latest.current.onState({ kind: "waiting" });
        await new Promise<void>((resolve) => {
          wake.current = resolve;
          controller.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        wake.current = null;
        if (closed) return;
        latest.current.onState({ kind: "opening" });
      }
      const decoded = await fetching.fetched.decode(controller.signal);
      if ("kind" in decoded) {
        if (!closed) latest.current.onState(decoded);
        return;
      }
      if (closed) {
        decoded.book.destroy();
        return;
      }
      opened = decoded;
      const { book } = opened;
      book.transformTarget.addEventListener("data", clean);
      const created = document.createElement("foliate-view");
      if (!(created instanceof View))
        throw new Error("Foliate's view is not defined.");
      reader = created;
      reader.className = "block size-full";
      reader.addEventListener("relocate", onRelocate);
      reader.addEventListener("load", onLoad);
      reader.addEventListener("external-link", onExternal);
      element.append(reader);
      await reader.open(book);
      if (closed) return;
      setView(reader);
      const saved = latest.current.opened;
      try {
        await reader.init({ lastLocation: saved, showTextStart: !saved });
      } catch {
        // A saved place the book no longer has: start at the text instead.
        await reader.init({ showTextStart: true });
      }
      if (closed) return;
      setToc(book.toc ?? []);
      const picture = await coverOf(book);
      if (closed) return;
      cover = picture ? URL.createObjectURL(picture) : null;
      latest.current.onState({
        kind: "ready",
        contents: (book.toc ?? []).length > 0,
        cover,
      });
    })().catch((error: unknown) => {
      if (closed) return;
      const message = errorMessage(error);
      setFailed(message);
      latest.current.onState({ kind: "failed", message });
    });
    return () => {
      closed = true;
      controller.abort();
      reader?.close();
      reader?.remove();
      opened?.book.destroy();
      void fetched?.close();
      if (cover) URL.revokeObjectURL(cover);
      setView(null);
    };
  }, [url, version, format]);

  // The page's layout and colors follow the settings and the room there is.
  const colors = ReaderSettings.colors(settings.theme);
  useEffect(() => {
    const renderer = view?.renderer;
    if (!renderer) return;
    renderer.setAttribute("flow", settings.layout);
    renderer.setAttribute("max-column-count", full && wide ? "2" : "1");
    renderer.setAttribute("max-inline-size", "680px");
    renderer.setAttribute("gap", "6%");
    renderer.setAttribute("margin", wide ? "36px" : "24px");
    const page = root.current ? getComputedStyle(root.current) : null;
    renderer.setStyles?.(
      bookStyles(settings.size, {
        ink: colors?.ink ?? page?.color ?? "inherit",
        line: colors?.line ?? page?.borderColor ?? "currentColor",
        link: colors?.link ?? "inherit",
        dark:
          colors?.dark ?? document.documentElement.classList.contains("dark"),
      }),
    );
  }, [view, settings, full, wide, colors]);

  const percent = Math.round((scrub ?? where?.fraction ?? 0) * 100);
  const chapter = where?.chapter ?? "";
  const hidden = full && !bars;
  const iconButton = "pointer-coarse:size-11 text-[color:var(--ink-muted)]";
  const pageStyle = colors
    ? {
        "--page": colors.page,
        "--ink": colors.ink,
        "--ink-muted": colors.muted,
        "--page-line": colors.line,
      }
    : undefined;

  return (
    <section
      ref={root}
      aria-label={`Reading ${props.name}`}
      aria-hidden={mode === "cover" ? true : undefined}
      inert={mode === "cover" ? true : undefined}
      data-book-reader={mode}
      style={pageStyle}
      onPointerDown={(event) => {
        // A swipe on the reader's bars never changes files.
        if (mode === "reading") event.stopPropagation();
      }}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden",
        colors
          ? "bg-[color:var(--page)] text-[color:var(--ink)]"
          : "bg-card text-card-foreground [--ink-muted:var(--color-muted-foreground)] [--page-line:var(--color-border)]",
        mode === "cover" && "invisible absolute inset-0 rounded-md",
        mode === "reading" &&
          !full &&
          "absolute inset-0 rounded-md border border-[color:var(--page-line)]",
        full && "fixed inset-0 z-50",
      )}
    >
      {full && (
        <div
          className={cn(
            "absolute inset-x-0 top-0 z-10 flex h-[calc(3.25rem+env(safe-area-inset-top))] items-center gap-1 border-b border-[color:var(--page-line)] bg-[color:var(--page,var(--color-card))]/90 px-2 pt-[env(safe-area-inset-top)] backdrop-blur-md transition-[opacity,translate] duration-200",
            hidden && "pointer-events-none -translate-y-2 opacity-0",
          )}
        >
          <Button
            variant="ghost"
            size="icon"
            aria-label="Leave full screen"
            className={iconButton}
            onClick={() => fullscreen(false)}
          >
            <X />
          </Button>
          <p className="min-w-0 flex-1 truncate text-[15px] font-semibold">
            {props.name}
          </p>
        </div>
      )}
      <div
        className={cn(
          "relative min-h-0 flex-1",
          full &&
            "absolute inset-[env(safe-area-inset-top)_env(safe-area-inset-right)_env(safe-area-inset-bottom)_env(safe-area-inset-left)]",
        )}
      >
        <div ref={host} className="absolute inset-0" />
        {(failed !== null || view === null) && (
          <p
            role={failed === null ? "status" : "alert"}
            className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-pretty text-[color:var(--ink-muted)]"
          >
            {failed ?? (
              <>
                <Spinner size={24} />
                <span className="sr-only">Opening the book</span>
              </>
            )}
          </p>
        )}
        {hidden && (
          <p
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-[max(0.375rem,env(safe-area-inset-bottom))] text-center text-[11.5px] tabular-nums text-[color:var(--ink-muted)]"
          >
            {percent}%{chapter ? ` · ${chapter}` : ""}
          </p>
        )}
      </div>
      <footer
        className={cn(
          "grid shrink-0 grid-cols-[auto_auto_auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-0.5 border-t border-[color:var(--page-line)] px-1.5 pt-0.5 pb-1.5",
          full &&
            "absolute inset-x-0 bottom-0 z-10 bg-[color:var(--page,var(--color-card))]/90 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-md transition-[opacity,translate] duration-200",
          hidden && "pointer-events-none translate-y-2 opacity-0",
        )}
      >
        <Button
          variant="ghost"
          size="icon"
          aria-label="Stop reading"
          className={iconButton}
          onClick={props.onStop}
        >
          <X />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Contents"
          disabled={!toc?.length}
          className={iconButton}
          onClick={() => props.onSheet("contents")}
        >
          <List />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Previous page"
          disabled={!view}
          className={iconButton}
          onClick={() => turn("left")}
        >
          <ChevronLeft />
        </Button>
        <p className="flex min-w-0 justify-center gap-2 px-1 text-[12.5px] text-[color:var(--ink-muted)]">
          <span className="min-w-0 truncate">{chapter}</span>
          {where && <span className="tabular-nums">{percent}%</span>}
        </p>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Next page"
          disabled={!view}
          className={iconButton}
          onClick={() => turn("right")}
        >
          {/* A mirrored ChevronLeft, as the preview's own next button. */}
          <ChevronLeft className="-scale-x-100" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Text and page"
          className={iconButton}
          onClick={() => props.onSheet("settings")}
        >
          <Type />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={full ? "Leave full screen" : "Full screen"}
          aria-pressed={full}
          className={iconButton}
          onClick={() => fullscreen(!full)}
        >
          {full ? <Minimize2 /> : <Maximize2 />}
        </Button>
        <input
          type="range"
          min={0}
          max={1}
          step={0.001}
          value={scrub ?? where?.fraction ?? 0}
          disabled={!view}
          aria-label="Position in the book"
          aria-valuetext={`${percent}%`}
          className="col-span-full h-[18px] w-full accent-[color:var(--color-primary)]"
          onChange={(event) => setScrub(Number(event.currentTarget.value))}
          onPointerUp={() => {
            if (scrub !== null) jump((reader) => reader.goToFraction(scrub));
            setScrub(null);
          }}
          onKeyUp={() => {
            if (scrub !== null) jump((reader) => reader.goToFraction(scrub));
            setScrub(null);
          }}
        />
        {props.message && (
          <p
            role="status"
            className="col-span-full px-2 pb-1 text-xs text-pretty text-[color:var(--ink-muted)]"
          >
            {props.message}
          </p>
        )}
      </footer>
      <Sheet
        open={sheet === "contents"}
        title="Contents"
        onClose={() => props.onSheet(null)}
      >
        {toc === null || toc.length === 0 ? (
          <p
            role={failed === null ? "status" : "alert"}
            className="px-3 py-2 text-sm text-pretty text-muted-foreground"
          >
            {failed ??
              (toc === null ? (
                <span className="flex justify-center py-2">
                  <Spinner />
                  <span className="sr-only">Opening the contents</span>
                </span>
              ) : (
                "This book has no contents."
              ))}
          </p>
        ) : (
          <Contents
            items={toc}
            current={where?.href ?? null}
            onPick={(href) => {
              props.onSheet(null);
              if (latest.current.mode === "cover") props.onStart();
              jump((reader) => reader.goTo(href));
            }}
          />
        )}
      </Sheet>
      <Sheet
        open={sheet === "settings"}
        title="Text and page"
        onClose={() => props.onSheet(null)}
      >
        <Settings settings={settings} onChange={setSettings} />
      </Sheet>
    </section>
  );
}

/** What Foliate says of a new place: how far, its CFI and its chapter in the contents. */
function relocation(detail: unknown) {
  const field = (from: unknown, name: string): unknown =>
    typeof from === "object" && from !== null && name in from
      ? Object.getOwnPropertyDescriptor(from, name)?.value
      : undefined;
  const fraction = field(detail, "fraction");
  const cfi = field(detail, "cfi");
  const item = field(detail, "tocItem");
  const label = field(item, "label");
  const href = field(item, "href");
  return {
    fraction:
      typeof fraction === "number" && Number.isFinite(fraction)
        ? Math.min(1, Math.max(0, fraction))
        : 0,
    cfi: typeof cfi === "string" ? cfi : null,
    chapter: typeof label === "string" ? label.trim() || null : null,
    href: typeof href === "string" ? href : null,
  };
}

/** The book's cover picture, if it names one, at its own resolution. */
async function coverOf(book: OpenedBook["book"]) {
  try {
    return (await book.getCover()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether `value` is a document, also one of the book's frames, whose own `Document` is not
 * this window's.
 */
function isDocument(value: unknown): value is Document {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeType" in value &&
    value.nodeType === Node.DOCUMENT_NODE
  );
}

/** A sheet from the bottom on a phone, a small dialog elsewhere. */
function Sheet({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const narrow = Device.useNarrow();
  if (!open) return null;
  if (narrow)
    return (
      <Drawer
        open
        showSwipeHandle
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        <DrawerContent data-book-sheet className="max-h-[75dvh]">
          <DrawerHeader className="px-4 pt-3 pb-2 text-left">
            <DrawerTitle className="text-lg">{title}</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 overflow-y-auto px-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {children}
          </div>
        </DrawerContent>
      </Drawer>
    );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        data-book-sheet
        className="grid max-h-[min(560px,calc(100dvh-4rem))] grid-rows-[auto_minmax(0,1fr)] overflow-clip p-0"
      >
        <DialogHeader className="mb-0 px-5 pt-4 pr-12 pb-2">
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto px-2 pb-4">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

function Contents({
  items,
  current,
  onPick,
}: {
  items: readonly TocItem[];
  current: string | null;
  onPick: (href: string) => void;
}) {
  return (
    <ul className="grid gap-0.5 [&_ul]:pl-3.5">
      {items.map((item, index) => (
        <li key={`${item.href ?? ""}-${index}`}>
          <button
            type="button"
            disabled={!item.href}
            aria-current={item.href === current ? "true" : undefined}
            className="flex min-h-11 w-full cursor-pointer items-center rounded-lg px-3 py-2 text-left text-sm leading-snug [overflow-wrap:anywhere] hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset disabled:cursor-default aria-[current=true]:bg-muted aria-[current=true]:font-medium"
            onClick={() => item.href && onPick(item.href)}
          >
            {item.label?.trim() || "Untitled"}
          </button>
          {item.subitems && item.subitems.length > 0 && (
            <Contents items={item.subitems} current={current} onPick={onPick} />
          )}
        </li>
      ))}
    </ul>
  );
}

const themes: readonly { theme: PageTheme; label: string }[] = [
  { theme: "nimbus", label: "Nimbus" },
  { theme: "light", label: "Light" },
  { theme: "sepia", label: "Sepia" },
  { theme: "dark", label: "Dark" },
];

function Settings({
  settings,
  onChange,
}: {
  settings: ReaderSettings;
  onChange: (next: ReaderSettings) => void;
}) {
  const heading =
    "mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase";
  return (
    <div className="grid gap-5 px-3 pt-1 pb-2">
      <section aria-labelledby="reader-size">
        <h3 id="reader-size" className={heading}>
          Text size
        </h3>
        <div className="grid h-11 grid-cols-[3rem_1fr_3rem] items-center rounded-lg border text-center">
          <Button
            variant="ghost"
            className="h-full rounded-r-none text-sm"
            aria-label="Smaller text"
            disabled={settings.size <= ReaderSettings.minSize}
            onClick={() => onChange(ReaderSettings.resize(settings, -1))}
          >
            A
          </Button>
          <span className="text-sm tabular-nums">{settings.size}%</span>
          <Button
            variant="ghost"
            className="h-full rounded-l-none text-lg"
            aria-label="Larger text"
            disabled={settings.size >= ReaderSettings.maxSize}
            onClick={() => onChange(ReaderSettings.resize(settings, 1))}
          >
            A
          </Button>
        </div>
      </section>
      <section aria-labelledby="reader-page">
        <h3 id="reader-page" className={heading}>
          Page
        </h3>
        <div className="grid grid-cols-4 gap-2">
          {themes.map(({ theme, label }) => {
            const colors = ReaderSettings.colors(theme);
            return (
              <button
                key={theme}
                type="button"
                aria-pressed={settings.theme === theme}
                style={
                  colors
                    ? { background: colors.page, color: colors.ink }
                    : undefined
                }
                className={cn(
                  "h-13 cursor-pointer rounded-lg border text-[13px] font-medium aria-pressed:outline-2 aria-pressed:outline-offset-1 aria-pressed:outline-ring",
                  !colors && "bg-card text-card-foreground",
                )}
                onClick={() => onChange({ ...settings, theme })}
              >
                {label}
              </button>
            );
          })}
        </div>
      </section>
      <section aria-labelledby="reader-layout">
        <h3 id="reader-layout" className={heading}>
          Layout
        </h3>
        <div className="grid grid-cols-2 gap-1 rounded-lg border p-1">
          {(
            [
              ["paginated", "Pages"],
              ["scrolled", "Scroll"],
            ] as const
          ).map(([layout, label]) => (
            <button
              key={layout}
              type="button"
              aria-pressed={settings.layout === layout}
              className="h-9 cursor-pointer rounded-md text-sm font-medium text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
              onClick={() => onChange({ ...settings, layout })}
            >
              {label}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
