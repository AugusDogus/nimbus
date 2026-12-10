import type { ComponentProps } from "react";
import { NameSplit } from "@/lib/name-split";
import { TextDirection } from "@/lib/text-direction";
import { cn } from "@/lib/utils";

/** Ranges of the name to mark, as search marks what matched, by index into the name. */
type Marks = readonly (readonly [number, number])[];

/** Draws an element's `data-text` as generated content. */
const drawn = "before:content-[attr(data-text)]";

/**
 * The name from `from` to `to` in a box of `className` and direction `dir`, isolated from what
 * is around it, its text as `draw` gives it for a range. Unmarked, the box draws the text itself;
 * marked, it holds pieces that are each marked or not.
 */
function Part({
  from,
  to,
  marks,
  draw,
  dir,
  className,
}: {
  from: number;
  to: number;
  marks: Marks;
  draw: (from: number, to: number) => string;
  dir: TextDirection;
  className?: string;
}) {
  const pieces: { from: number; to: number; marked: boolean }[] = [];
  let at = from;
  for (const [start, end] of marks) {
    const markFrom = Math.max(start, at);
    const markTo = Math.min(end, to);
    if (markFrom >= markTo) continue;
    if (markFrom > at) pieces.push({ from: at, to: markFrom, marked: false });
    pieces.push({ from: markFrom, to: markTo, marked: true });
    at = markTo;
  }
  if (!pieces.length)
    return (
      <span
        dir={dir}
        data-text={draw(from, to)}
        className={className ? `${className} ${drawn}` : drawn}
      />
    );
  if (at < to) pieces.push({ from: at, to, marked: false });
  return (
    <span dir={dir} className={className}>
      {pieces.map((piece, index) =>
        piece.marked ? (
          <mark
            key={index}
            data-text={draw(piece.from, piece.to)}
            className={`rounded-xs bg-primary/20 text-inherit ${drawn}`}
          />
        ) : (
          <span
            key={index}
            data-text={draw(piece.from, piece.to)}
            className={drawn}
          />
        ),
      )}
    </span>
  );
}

const shape =
  "inline-grid min-w-0 max-w-full whitespace-pre *:col-start-1 *:row-start-1";

/**
 * A file or folder name on one line. A name that fits shows whole; a longer one gives way in the
 * middle, "Q4-board-deck…v4-notes.pdf", so its end and extension always show (see `NameSplit`),
 * and it follows the width it is given with no measuring.
 *
 * The whole name is the real text, laid out but not painted: it sets the height, and it is what
 * selection, copying, find in page and assistive technology read. Over it the shown name is drawn
 * from generated content, which none of those read, so the name never reads twice or in pieces.
 *
 * The shown name is one paragraph in the direction opposite the name's, so the tail comes first
 * and the head follows it on the line, on the side the name reads from. The head can break before
 * any character (see `NameSplit.breakable`) and the browser draws such a break as "…", so the
 * first line, the only one shown, ends with the head's characters that fit, the ellipsis right
 * after them and then the tail, with any space left over after the whole. A name that fits does
 * not break: the shown name counts towards the width, not the height.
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
  const direction = TextDirection.of(name);
  return (
    <span
      dir={direction}
      data-file-name
      // Rows mount continuously while a long folder scrolls, so classes merge only when given.
      className={className ? cn(shape, className) : shape}
      {...props}
    >
      {/* The clip hides colour emoji, which ignore a transparent colour. */}
      <span className="overflow-hidden bg-clip-text text-transparent [-webkit-text-fill-color:transparent] selection:[-webkit-text-fill-color:transparent]">
        {name}
      </span>
      {/* Its direction is the name's reversed, so its end is the side the name reads from. */}
      <span
        aria-hidden
        dir={TextDirection.reversed(direction)}
        className="pointer-events-none h-0 min-h-full overflow-hidden whitespace-pre-wrap text-end [-webkit-hyphenate-character:'…'] [hyphenate-character:'…']"
      >
        {/* Only too narrow for the tail itself does the tail give way, at its end. */}
        <Part
          from={head.length}
          to={name.length}
          marks={marks}
          draw={(from, to) => name.slice(from, to)}
          dir={direction}
          className="inline-block max-w-full overflow-clip text-ellipsis whitespace-pre"
        />
        {head && (
          <Part
            from={0}
            to={head.length}
            marks={marks}
            draw={(from, to) =>
              NameSplit.breakable(name.slice(from, to), name.slice(0, from))
            }
            dir={direction}
          />
        )}
      </span>
    </span>
  );
}
