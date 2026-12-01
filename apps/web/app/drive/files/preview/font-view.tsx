import { useQuery } from "@tanstack/react-query";
import { useEffect, useId } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { fontName } from "./font-name";
import { PreviewShape } from "./preview-shape";

/** Fonts larger than this are not loaded into the page; large CJK fonts stay well below it. */
const MAX_BYTES = 32 * 1024 * 1024;

const SIZES = [12, 18, 24, 36, 48, 72];
const SAMPLE = "The quick brown fox jumps over the lazy dog.";

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    String.fromCodePoint(from + i),
  );

/** Characters the specimen offers: Latin, Greek, Cyrillic and common symbols. */
const CANDIDATES = [
  ...range(0x21, 0x7e),
  ...range(0xa1, 0xff),
  ...range(0x100, 0x17f),
  ...range(0x391, 0x3a9),
  ...range(0x3b1, 0x3c9),
  ...range(0x410, 0x44f),
  ..."–—‘’‚“”„†‡•…‰‹›€™←↑→↓∞≈≠≤≥",
  // A soft hyphen draws nothing, and U+03A2 is unassigned: every font measures them alike.
].filter((char) => char !== "\u00ad" && char !== "\u03a2");

type Font =
  | {
      type: "loaded";
      name: string | null;
      face: FontFace;
      /** The candidates the font draws itself. */
      characters: string[];
    }
  | { type: "too-large" }
  | { type: "unreadable" };

/** Load the font from its bytes under `family`, a name nothing else on the page uses. */
async function loadFont(url: string, family: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok)
    throw new Error(
      response.status === 404
        ? "This file no longer exists. Refresh the folder to see its current contents."
        : "The preview could not be loaded. The file is unchanged; download it to open it on your device.",
    );
  if (Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    return { type: "too-large" } satisfies Font;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const face = new FontFace(family, bytes);
  try {
    await face.load();
  } catch {
    // The browser's font checks refused it: damaged, or not a font it supports.
    return { type: "unreadable" } satisfies Font;
  }
  // Measured with the font on the page for only this synchronous moment.
  document.fonts.add(face);
  const characters = coveredCharacters(family);
  document.fonts.delete(face);
  return {
    type: "loaded",
    name: await fontName(bytes),
    face,
    characters,
  } satisfies Font;
}

/**
 * The characters `family` draws itself. A character it lacks falls back to the generic font
 * after it, so it measures differently behind two different generic fonts.
 */
function coveredCharacters(family: string) {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return CANDIDATES;
  const width = (font: string, char: string) => {
    context.font = font;
    return context.measureText(char).width;
  };
  return CANDIDATES.filter(
    (char) =>
      width(`32px "${family}", monospace`, char) ===
      width(`32px "${family}", serif`, char),
  );
}

/** Name a file without its extension, for a font whose name table cannot be read. */
const baseName = (name: string) => name.replace(/\.[^.]+$/, "");

/**
 * A font specimen: its name, a sample at several sizes and the characters it draws. The font is
 * loaded from the file's bytes under a family name made for this view and removed with it, so
 * nothing else on the page can use it.
 */
export default function FontView({ name, url }: { name: string; url: string }) {
  const family = `nimbus-font-preview-${useId().replace(/[^\w-]/g, "")}`;
  const font = useQuery({
    queryKey: ["font", url, family],
    queryFn: ({ signal }) => loadFont(url, family, signal),
    staleTime: 0,
    gcTime: 0,
  });
  const face = font.data?.type === "loaded" ? font.data.face : null;
  useEffect(() => {
    if (!face) return;
    document.fonts.add(face);
    return () => {
      document.fonts.delete(face);
    };
  }, [face]);

  if (font.isPending)
    return (
      <Skeleton
        aria-label="Loading preview"
        className={cn(
          PreviewShape.frame,
          "border-transparent motion-reduce:animate-none",
        )}
      />
    );
  if (font.isError || font.data.type !== "loaded")
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded-md bg-muted p-6">
        <p role="alert" className="max-w-sm text-pretty text-center text-sm">
          {font.isError
            ? font.error.message
            : font.data.type === "too-large"
              ? `Fonts over ${MAX_BYTES / 1024 / 1024} MB are not previewed. Download it to open it on your device.`
              : "This font could not be read. Download it to open it on your device."}
        </p>
      </div>
    );
  const fontFamily = `"${family}"`;
  return (
    <div className={PreviewShape.frame} data-preview-scroll>
      <div className="space-y-6 p-4 sm:p-6">
        <p className="text-sm text-muted-foreground">
          {font.data.name ?? baseName(name)}
        </p>
        <div className="space-y-3">
          {SIZES.map((size) => (
            <div key={size} className="flex items-baseline gap-3">
              <span className="w-6 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                {size}
              </span>
              <p
                className="min-w-0 leading-tight break-words"
                style={{ fontFamily, fontSize: size }}
              >
                {SAMPLE}
              </p>
            </div>
          ))}
        </div>
        {font.data.characters.length > 0 && (
          <p
            className="text-2xl leading-relaxed tracking-wider break-all"
            style={{ fontFamily }}
          >
            {font.data.characters.join(" ")}
          </p>
        )}
      </div>
    </div>
  );
}
