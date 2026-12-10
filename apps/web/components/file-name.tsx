import type { ComponentProps } from "react";
import { NameSplit } from "@/lib/name-split";
import { cn } from "@/lib/utils";

/** Ranges of the name to mark, as search marks what matched, by index into the name. */
type Marks = readonly (readonly [number, number])[];

/** Draws an element's `data-text` as generated content. */
const drawn = "before:content-[attr(data-text)]";

/**
 * The name from `from` to `to` in a box of `className`. Unmarked, the box draws the text itself,
 * so nothing inside it reaches past the box; marked, it holds pieces that are each marked or not.
 */
function Part({
  name,
  from,
  to,
  marks,
  className,
}: {
  name: string;
  from: number;
  to: number;
  marks: Marks;
  className: string;
}) {
  const pieces: { text: string; marked: boolean }[] = [];
  let at = from;
  for (const [start, end] of marks) {
    const markFrom = Math.max(start, at);
    const markTo = Math.min(end, to);
    if (markFrom >= markTo) continue;
    if (markFrom > at)
      pieces.push({ text: name.slice(at, markFrom), marked: false });
    pieces.push({ text: name.slice(markFrom, markTo), marked: true });
    at = markTo;
  }
  if (!pieces.length)
    return (
      <span
        data-text={name.slice(from, to)}
        className={`${className} ${drawn}`}
      />
    );
  if (at < to) pieces.push({ text: name.slice(at, to), marked: false });
  return (
    <span className={className}>
      {pieces.map(({ text, marked }, index) =>
        marked ? (
          <mark
            key={index}
            data-text={text}
            className={`rounded-xs bg-primary/20 text-inherit ${drawn}`}
          />
        ) : (
          <span key={index} data-text={text} className={drawn} />
        ),
      )}
    </span>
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
      {/* The clip hides colour emoji, which ignore a transparent colour. */}
      <span className="overflow-hidden bg-clip-text text-transparent [-webkit-text-fill-color:transparent] selection:[-webkit-text-fill-color:transparent]">
        {name}
      </span>
      <span
        aria-hidden
        className="pointer-events-none flex min-w-0 overflow-hidden"
      >
        <Part
          name={name}
          from={0}
          to={head.length}
          marks={marks}
          className="min-w-0 overflow-hidden text-ellipsis"
        />
        {/* Only too narrow for the tail itself does the tail give way, at its end. */}
        <Part
          name={name}
          from={head.length}
          to={name.length}
          marks={marks}
          className="max-w-full shrink-0 overflow-hidden text-ellipsis"
        />
      </span>
    </span>
  );
}
