import { useCallback } from "react";
import { cn } from "@/lib/utils";
import { OfficeLoad } from "./office-load";
import { OfficeQuery, type OfficeResult } from "./office-query";
import type {
  Block,
  Outline,
  OutlineFormat,
  Section,
} from "@nimbus/documents/outline";
import type { OutlineRequest } from "./outline.worker";
import { PreviewShape } from "./preview-shape";

type Ready = Extract<Outline, { type: "ready" }>;

const loaders = new Map<
  OutlineFormat,
  (url: string, signal: AbortSignal) => Promise<OfficeResult<Ready>>
>();
const loader = (format: OutlineFormat) => {
  const known = loaders.get(format);
  if (known) return known;
  const load = async (
    url: string,
    signal: AbortSignal,
  ): Promise<OfficeResult<Ready>> => {
    const bytes = await OfficeLoad.bytes(url, signal);
    if (bytes === "too-large") return { type: "too-large" };
    const request: OutlineRequest = { bytes, format };
    const outline = await OfficeLoad.inWorker<Outline>(
      new Worker(new URL("./outline.worker.ts", import.meta.url), {
        type: "module",
      }),
      request,
      [bytes.buffer],
      signal,
      { type: "too-large" },
    );
    return outline.type === "ready"
      ? { type: "ready", value: outline }
      : outline;
  };
  loaders.set(format, load);
  return load;
};

/**
 * A picture from the file, shown from an object URL made when the image mounts and released when
 * it unmounts.
 */
function Picture({ image }: { image: Ready["images"][string] }) {
  const attach = useCallback(
    (element: HTMLImageElement | null) => {
      if (element === null) return;
      const url = URL.createObjectURL(
        new Blob([image.bytes.slice()], { type: image.mime }),
      );
      element.src = url;
      return () => URL.revokeObjectURL(url);
    },
    [image],
  );
  return (
    <img
      ref={attach}
      alt=""
      className="h-auto max-w-full self-start rounded-sm"
    />
  );
}

const headingSize = ["text-xl", "text-lg", "text-base"];

function BlockView({
  block,
  pictures,
}: {
  block: Block;
  pictures: Ready["images"];
}) {
  switch (block.type) {
    case "heading":
      return (
        <p
          role="heading"
          aria-level={block.level}
          className={cn(
            "text-pretty font-semibold",
            headingSize[block.level - 1] ?? "text-base",
          )}
        >
          {block.text}
        </p>
      );
    case "paragraph":
      return <p className="whitespace-pre-line text-pretty">{block.text}</p>;
    case "item":
      return (
        <p
          className="flex gap-2 text-pretty"
          style={{ paddingInlineStart: `${block.level * 1.25}rem` }}
        >
          <span aria-hidden>•</span>
          <span>{block.text}</span>
        </p>
      );
    case "table":
      return (
        <div className="overflow-x-auto">
          <table className="border-collapse text-left text-sm">
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td
                      key={index}
                      className="whitespace-pre-line border px-2 py-1"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "image": {
      const image = pictures[block.path];
      return image === undefined ? null : <Picture image={image} />;
    }
  }
}

function SectionView({
  section,
  number,
  slides,
  pictures,
}: {
  section: Section;
  number: number;
  slides: boolean;
  pictures: Ready["images"];
}) {
  const blocks = section.blocks.map((block, index) => (
    <BlockView key={index} block={block} pictures={pictures} />
  ));
  if (!slides) return <div className="flex flex-col gap-3">{blocks}</div>;
  return (
    <section
      aria-label={`Slide ${number}`}
      className="flex flex-col gap-3 rounded-md border bg-background p-4"
    >
      <p className="text-xs text-muted-foreground">Slide {number}</p>
      {section.title !== null && section.title !== "" && (
        <p role="heading" aria-level={2} className="text-lg font-semibold">
          {section.title}
        </p>
      )}
      {blocks}
    </section>
  );
}

function OutlineBody({
  outline,
  slides,
  textOnly,
}: {
  outline: Ready;
  slides: boolean;
  /** Whether only the text could be read, which is said above it. */
  textOnly: boolean;
}) {
  const pictures = outline.images;
  return (
    <div className={PreviewShape.frame} data-preview-scroll>
      <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4 text-sm">
        {textOnly && (
          <p className="text-xs text-muted-foreground">
            Text only. Formatting and pictures are not shown.
          </p>
        )}
        {outline.sections.map((section, index) => (
          <SectionView
            key={index}
            section={section}
            number={index + 1}
            slides={slides}
            pictures={pictures}
          />
        ))}
        {outline.moreSections && (
          <p className="text-xs text-muted-foreground">
            Showing the first part of this file. Download it to see the rest.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Slides (pptx, odp, ppt), OpenDocument text (odt), RTF or Word 97-2003 documents (doc) as
 * their text and pictures in reading order, without their layout. Text renders as text, so Find in page works.
 */
export default function OutlineView({
  url,
  format,
}: {
  url: string;
  format: OutlineFormat;
}) {
  return (
    <OfficeQuery
      url={url}
      load={loader(format)}
      render={(outline) => (
        <OutlineBody
          outline={outline}
          slides={format === "pptx" || format === "odp" || format === "ppt"}
          textOnly={format === "doc" || format === "ppt"}
        />
      )}
    />
  );
}
