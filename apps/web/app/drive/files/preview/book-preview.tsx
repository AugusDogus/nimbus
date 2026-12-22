import { useRef, useState } from "react";
import * as z from "zod/mini";
import { lazyComponent } from "@/components/lazy-component";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { BookFormat } from "@/lib/file-kind";
import type { ReaderSheet, ReaderState } from "./book-reader";
import { thumbnailSrc } from "../entry-thumbnail";
import { useReading, type PlaceStore } from "./use-reading";

/** What the server says of a book, sent with the file's details. */
export type BookFacts = {
  title: string | null;
  author: string | null;
  /**
   * `protected`: the book's text is encrypted, so its card says so and the reader never loads
   * it. `unknown`: its headers are damaged or unread, so the reader loads it only once asked,
   * which on a view-only link spends the view only then.
   */
  protection: "none" | "protected" | "unknown";
};

const noFacts: BookFacts = { title: null, author: null, protection: "none" };

/**
 * Where a book's title, author and cover come from, and where its reader's place is kept.
 * `drive`: the signed-in drive's file details, undefined until they arrive, which the card waits
 * for so nothing shifts, and the account keeps the place. `link`: what a public link's page
 * received with the link, parsed here rather than at the page's startup, and no place is kept;
 * `download` says whether the link lets its visitors download the book. `unknown`: neither, so
 * the card shows the file name.
 */
export type BookSource =
  | {
      kind: "drive";
      path: string;
      facts: BookFacts | undefined;
      /** The book's thumbnail, drawn from its cover, when it names one. */
      cover: string | undefined;
    }
  | {
      kind: "link";
      token: string;
      entry: Parameters<typeof thumbnailSrc>[0];
      facts: unknown;
      download: boolean;
    }
  | { kind: "unknown" };

const linkFacts = z.object({
  title: z.nullable(z.string()),
  author: z.nullable(z.string()),
  cover: z.boolean(),
  protection: z.enum(["none", "protected", "unknown"]),
  version: z.nullable(z.string()),
});

/** The facts, cover and place store a source gives the card. */
function resolve(book: BookSource): {
  facts: BookFacts | undefined;
  cover: string | undefined;
  place: PlaceStore;
  /** Whether the card can point to a download: a view-only link has none. */
  download: boolean;
  /** The version the facts were read from, which the reader's first request names. */
  version: string | null;
} {
  switch (book.kind) {
    case "drive":
      return {
        facts: book.facts,
        cover: book.cover,
        place: { kind: "account", path: book.path },
        download: true,
        version: null,
      };
    case "link": {
      const parsed = linkFacts.safeParse(book.facts);
      return {
        facts: parsed.success
          ? parsed.data
          : { ...noFacts, protection: "unknown" },
        cover:
          parsed.success && parsed.data.cover
            ? thumbnailSrc(book.entry, book.token)
            : undefined,
        // A visitor's place is not saved: they have no account here.
        place: { kind: "none" },
        download: book.download,
        version: parsed.success ? parsed.data.version : null,
      };
    }
    case "unknown":
      return {
        facts: noFacts,
        cover: undefined,
        place: { kind: "none" },
        download: false,
        version: null,
      };
  }
}

const BookReader = lazyComponent(() => import("./book-reader"));

const formatLabel: Record<BookFormat, string> = {
  epub: "EPUB",
  mobi: "MOBI",
  azw3: "AZW3",
};

/**
 * Why the book could not be opened, as its card says under its buttons, or null while it can
 * be. A copy-protected book says so in place of the buttons instead. Where the book cannot be
 * downloaded, as on a view-only link, the card does not suggest it.
 */
function refusal(state: ReaderState, download: boolean) {
  switch (state.kind) {
    case "failed":
      return download
        ? `${state.message} You can still download it.`
        : state.message;
    case "too-large":
      return `${state.part === "text" ? "This book's text" : "This book"} is larger than the ${Math.round(state.limit / (1024 * 1024))} MB the reader opens here.${download ? " Download it to read it in a book app." : ""}`;
    case "protected":
    case "opening":
    case "waiting":
    case "ready":
      return null;
  }
}

const protectedMessage = (download: boolean) =>
  `This book is copy-protected, so it can't be opened here.${download ? " Download it to read it in an app that holds its license." : ""}`;

/** Shown above this, a book counts as started: its cover says how far, and offers to go on. */
const STARTED = 0.005;

/**
 * A book in the preview: its cover, title and author, with Start reading and Contents. The
 * book is fetched and checked behind the cover meanwhile, and decoded only once the viewer
 * starts reading or opens its contents. Reading goes on in place of the cover and inside the
 * preview, until Stop reading or Escape brings the cover back.
 */
export default function BookPreview({
  name,
  url,
  format,
  book,
}: {
  name: string;
  url: string;
  format: BookFormat;
  book: BookSource;
}) {
  const source = resolve(book);
  const reading = useReading(source.place);
  const [mode, setMode] = useState<"cover" | "reading">("cover");
  /** Whether the viewer asked for the book: until then it is never decoded. */
  const [requested, setRequested] = useState(false);
  const read = () => {
    setRequested(true);
    setMode("reading");
  };
  const [full, setFull] = useState(false);
  const [sheet, setSheet] = useState<ReaderSheet | null>(null);
  const [state, setState] = useState<ReaderState>({ kind: "opening" });
  const start = useRef<HTMLButtonElement>(null);
  const ready = source.facts !== undefined && reading.status === "ready";
  const latest = reading.status === "ready" ? reading.latest : null;
  const started = latest !== null && latest.fraction > STARTED;
  const stop = () => {
    setFull(false);
    setMode("cover");
    if (reading.status === "ready") reading.flush();
    // The cover's button, now Continue reading, takes focus back from the bar.
    requestAnimationFrame(() => start.current?.focus());
  };
  const picture =
    state.kind === "ready" && state.cover !== null ? state.cover : source.cover;
  const refused = refusal(state, source.download);
  // Encrypted, as the server read it, or as the reader found it: never decrypted or shown.
  const locked =
    source.facts?.protection === "protected" || state.kind === "protected";
  // The reader loads the book behind its cover, unless nothing says it is not protected: then
  // only once asked.
  const loads =
    source.facts?.protection === "none" ||
    (source.facts?.protection === "unknown" && requested);
  // A book loaded only once asked offers its contents as one way to ask.
  const browsable =
    (source.facts?.protection === "unknown" && !requested) ||
    state.kind === "waiting" ||
    (state.kind === "ready" && state.contents);
  return (
    <div data-book className="relative flex min-h-0 min-w-0 flex-1">
      <div
        aria-hidden={mode === "reading" ? true : undefined}
        inert={mode === "reading" ? true : undefined}
        className={cn(
          "flex min-h-0 flex-1 items-center justify-center gap-8 overflow-y-auto rounded-md border bg-card p-6 max-md:flex-col max-md:gap-5 max-md:p-4 max-md:text-center",
          mode === "reading" && "invisible",
        )}
      >
        {ready && (
          <>
            <div className="grid aspect-[2/3] h-[min(390px,46dvh)] shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-sm font-semibold tracking-widest text-muted-foreground shadow-[0_2px_6px_rgb(0_0_0/0.3),0_18px_40px_-12px_rgb(0_0_0/0.5)] max-md:h-[min(285px,38dvh)]">
              {picture === undefined ? (
                <span aria-hidden>{formatLabel[format]}</span>
              ) : (
                <img
                  src={picture}
                  alt=""
                  decoding="async"
                  draggable={false}
                  className="size-full object-cover"
                />
              )}
            </div>
            <div className="grid min-w-0 max-w-[340px] gap-1.5 max-md:justify-items-center">
              <h2 className="text-[22px] leading-tight font-semibold text-balance [overflow-wrap:anywhere]">
                {source.facts?.title ?? name}
              </h2>
              {source.facts?.author && (
                <p className="text-muted-foreground">{source.facts.author}</p>
              )}
              {started && (
                <p className="text-[13px] tabular-nums text-muted-foreground">
                  {Math.round(latest.fraction * 100)}% read
                  {latest.chapter ? ` · ${latest.chapter}` : ""}
                </p>
              )}
              {locked ? (
                <p className="mt-3 text-sm text-pretty">
                  {protectedMessage(source.download)}
                </p>
              ) : (
                <div className="mt-3 flex flex-wrap gap-2 max-md:justify-center">
                  <Button
                    ref={start}
                    className="pointer-coarse:h-11"
                    disabled={refused !== null}
                    onClick={read}
                  >
                    {started ? "Continue reading" : "Start reading"}
                  </Button>
                  <Button
                    variant="secondary"
                    className="pointer-coarse:h-11"
                    disabled={!browsable}
                    onClick={() => {
                      setRequested(true);
                      setSheet("contents");
                    }}
                  >
                    Contents
                  </Button>
                </div>
              )}
              {refused !== null && (
                <p role="alert" className="mt-2 text-sm text-pretty">
                  {refused}
                </p>
              )}
            </div>
          </>
        )}
      </div>
      {reading.status === "ready" && loads && (
        <BookReader
          url={url}
          version={source.version}
          name={name}
          format={format}
          mode={mode}
          requested={requested}
          full={full}
          sheet={sheet}
          opened={reading.opened?.location ?? null}
          message={reading.message}
          onSheet={setSheet}
          onStart={read}
          onStop={stop}
          onFull={setFull}
          onMove={reading.move}
          onState={(next) => {
            setState(next);
            // A book that cannot be opened at all says why on its cover.
            if (next.kind === "protected" || next.kind === "too-large") {
              setFull(false);
              setMode("cover");
              setSheet(null);
            }
          }}
        />
      )}
    </div>
  );
}
