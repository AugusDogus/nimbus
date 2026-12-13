import type { AudioTags } from "./contracts/media";

const label = (value: string | undefined) =>
  value
    ?.replace(/[\x00-\x1f]/g, " ")
    .trim()
    .slice(0, 256) || null;

/** FFmpeg indents container, stream and chapter tags differently. Never accept arbitrary keys. */
function parse(lines: readonly string[], duration: number | null): AudioTags {
  const tags = new Map<string, string>();
  const chapters: { title: string; start: number; end: number }[] = [];
  let chapter: (typeof chapters)[number] | undefined;
  let cover = false;
  let container = false;
  let inChapters = false;
  for (const line of lines) {
    if (/^Input #0, /.test(line)) {
      container = true;
      continue;
    }
    if (/^  (Duration:|Stream |Chapters:)/.test(line)) {
      container = false;
      inChapters = line === "  Chapters:";
      chapter = undefined;
    }
    if (
      /^  Stream #0:\d+\S*: Video: (mjpeg|png|webp)\b.*\(attached pic\)/i.test(
        line,
      )
    )
      cover = true;
    if (container) {
      const tag =
        /^    (title|artist|author|album_artist|album|genre)\s*:\s*(.*)$/i.exec(
          line,
        );
      const value = label(tag?.[2]);
      if (tag && value) tags.set(tag[1].toLowerCase(), value);
    }
    if (!inChapters) continue;
    if (line.startsWith("    Chapter ")) {
      chapter = undefined;
      const time =
        /^    Chapter #0:\d+: start (\d+(?:\.\d+)?), end (\d+(?:\.\d+)?)$/.exec(
          line,
        );
      if (!time || chapters.length >= 2000) continue;
      const start = Number(time[1]);
      const end = Math.min(Number(time[2]), duration ?? Infinity);
      if (
        !Number.isFinite(end) ||
        end <= start ||
        start <= (chapters.at(-1)?.start ?? -1)
      )
        continue;
      chapter = { start, end, title: `Chapter ${chapters.length + 1}` };
      chapters.push(chapter);
    } else if (chapter) {
      const title = label(/^        title\s*:\s*(.*)$/i.exec(line)?.[1]);
      if (title) chapter.title = title;
    }
  }
  return {
    title: tags.get("title") ?? null,
    artist:
      tags.get("author") ??
      tags.get("artist") ??
      tags.get("album_artist") ??
      null,
    album: tags.get("album") ?? null,
    audiobook: /audio[ -]?book/i.test(tags.get("genre") ?? ""),
    cover,
    chapters,
  };
}
export const AudioTagsReader = { parse } as const;
