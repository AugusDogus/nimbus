import type { ComponentProps } from "react";
import { NameSplit } from "@/lib/name-split";
import { cn } from "@/lib/utils";

/** Ranges of the name to mark, as search marks what matched, by index into the name. */
type Marks = readonly (readonly [number, number])[];

/** The name from `from` to `to`, in pieces that are each marked or not. */
function pieces(name: string, from: number, to: number, marks: Marks) {
  const parts: { text: string; marked: boolean }[] = [];
  let at = from;
  for (const [start, end] of marks) {
    const markFrom = Math.max(start, at);
    const markTo = Math.min(end, to);
    if (markFrom >= markTo) continue;
    if (markFrom > at)
      parts.push({ text: name.slice(at, markFrom), marked: false });
    parts.push({ text: name.slice(markFrom, markTo), marked: true });
    at = markTo;
  }
  if (at < to) parts.push({ text: name.slice(at, to), marked: false });
  return parts.map(({ text, marked }, index) =>
    marked ? (
      <mark
        key={index}
        data-text={text}
        className="rounded-xs bg-primary/20 text-inherit before:content-[attr(data-text)]"
      />
    ) : (
      <span
        key={index}
        data-text={text}
        className="before:content-[attr(data-text)]"
      />
    ),
  );
}

const shape =
  "inline-grid min-w-0 max-w-full whitespace-pre *:col-start-1 *:row-start-1";

/**
 * A file or folder name on one line. A name that fits shows whole; a longer one gives way in the
 * middle, "Q4-board-dec…v4-notes.pdf", so its end and extension always show (see `NameSplit`),
 * and it follows the width it is given with no measuring.
 *
 * The whole name is the real text, laid out but not painted: it sets the width, and it is what
 * selection, copying, find in page and assistive technology read. Over it the shown name is drawn
 * from generated content, which none of those read, so the name never reads twice or in pieces.
 */
export function FileName({
  name,
  marks = [],
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  name: string;
  marks?: Marks;
}) {
  const { head } = NameSplit.of(name);
  return (
    <span
      dir="auto"
      data-file-name
      // Rows mount continuously while a long folder scrolls, so classes merge only when given.
      className={className ? cn(shape, className) : shape}
      {...props}
    >
      {/* The padding leaves room for the shown name's pieces, which kern apart, so a name that
          fits is never cut. The clip hides colour emoji, which ignore a transparent colour. */}
      <span className="overflow-hidden bg-clip-text pe-[0.2em] text-transparent [-webkit-text-fill-color:transparent] selection:[-webkit-text-fill-color:transparent]">
        {name}
      </span>
      <span
        aria-hidden
        className="pointer-events-none flex min-w-0 overflow-hidden"
      >
        <span className="min-w-0 overflow-hidden text-ellipsis">
          {pieces(name, 0, head.length, marks)}
        </span>
        {/* Only too narrow for the tail itself does the tail give way, at its end. */}
        <span className="max-w-full shrink-0 overflow-hidden text-ellipsis">
          {pieces(name, head.length, name.length, marks)}
        </span>
      </span>
    </span>
  );
}
