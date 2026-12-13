import { Bookmark, BookmarkPlus, ListMusic, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { AudioTags } from "@/server/contracts/media";
import { FileFacts } from "./file-facts";
import type { useListening } from "./use-listening";

export function BookNavigation({
  chapters,
  index,
  elapsed,
  seek,
  listening,
}: {
  chapters: AudioTags["chapters"];
  index: number;
  elapsed: number;
  seek: (seconds: number) => void;
  listening: ReturnType<typeof useListening>;
}) {
  const [panel, setPanel] = useState<"chapters" | "bookmarks" | null>(null);
  const [removed, setRemoved] = useState<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const { marks, edit, message } = listening;
  useLayoutEffect(() => {
    if (panel === "chapters")
      list.current
        ?.querySelector('[aria-current="true"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [panel]);
  const add = (mark: number) => {
    if (!edit || marks.length >= 500) return;
    edit([...new Set([...marks, mark])].sort((a, b) => a - b));
    setPanel("bookmarks");
    setRemoved(null);
  };
  const current = Math.round(elapsed * 1000);
  return (
    <div className="mt-2 border-t pt-2">
      <div className="flex items-center gap-1">
        {chapters.length > 0 && (
          <Button
            className="h-11 px-2"
            variant={panel === "chapters" ? "secondary" : "ghost"}
            aria-expanded={panel === "chapters"}
            onClick={() => setPanel(panel === "chapters" ? null : "chapters")}
          >
            <ListMusic className="size-4" /> Chapters
          </Button>
        )}
        <Button
          className="h-11 px-2"
          variant={panel === "bookmarks" ? "secondary" : "ghost"}
          aria-expanded={panel === "bookmarks"}
          onClick={() => setPanel(panel === "bookmarks" ? null : "bookmarks")}
        >
          <Bookmark className="size-4" /> Bookmarks
          {marks.length > 0 && (
            <span className="tabular-nums">{marks.length}</span>
          )}
        </Button>
        <Button
          className="ml-auto size-11"
          variant="ghost"
          size="icon"
          aria-label="Add bookmark"
          title="Add bookmark"
          disabled={!edit || marks.length >= 500 || marks.includes(current)}
          onClick={() => add(current)}
        >
          <BookmarkPlus />
        </Button>
      </div>
      {message && (
        <p role="status" className="py-2 text-sm text-muted-foreground">
          {message}
        </p>
      )}
      {panel && (
        <div
          ref={list}
          className="relative mt-2 max-h-52 overflow-y-auto overscroll-contain text-sm"
        >
          {panel === "chapters" ? (
            chapters.map((chapter, i) => (
              <button
                key={chapter.start}
                type="button"
                aria-current={i === index}
                className={cn(
                  "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-3 text-left hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset",
                  i === index && "bg-muted font-semibold",
                )}
                onClick={() => seek(chapter.start)}
              >
                <span className="text-xs tabular-nums text-muted-foreground">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1 py-2 [overflow-wrap:anywhere]">
                  {chapter.title}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {FileFacts.duration(chapter.end - chapter.start)}
                </span>
              </button>
            ))
          ) : (
            <>
              {removed !== null && (
                <div
                  role="status"
                  className="flex items-center justify-between px-2"
                >
                  Bookmark removed
                  <Button
                    variant="ghost"
                    className="h-11"
                    onClick={() => add(removed)}
                  >
                    Undo
                  </Button>
                </div>
              )}
              {!marks.length && removed === null && (
                <p className="p-3 text-muted-foreground">
                  Use the bookmark button to save your place.
                </p>
              )}
              {marks.length >= 500 && (
                <p className="p-3 text-muted-foreground">
                  Remove a bookmark to add another.
                </p>
              )}
              {marks.map((mark) => {
                const time = FileFacts.duration(Math.floor(mark / 1000));
                const chapter = chapters.findLast(
                  (c) => c.start <= mark / 1000,
                );
                return (
                  <div key={mark} className="flex items-center gap-1">
                    <button
                      type="button"
                      className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-3 text-left hover:bg-accent"
                      onClick={() => seek(mark / 1000)}
                    >
                      <span className="tabular-nums">{time}</span>
                      <span className="truncate text-muted-foreground">
                        {chapter?.title}
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-11"
                      aria-label={`Remove bookmark at ${time}`}
                      onClick={() => {
                        edit?.(marks.filter((m) => m !== mark));
                        setRemoved(mark);
                      }}
                    >
                      <X />
                    </Button>
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}
