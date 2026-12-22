import type { WebRouter } from "@/server/web-router";
import type { inferRouterOutputs } from "@trpc/server";
import { ByteSize } from "@/lib/byte-size";
import { LinkReach } from "@/lib/link-reach";
import type { TextContent } from "./text-content";

type Outputs = inferRouterOutputs<WebRouter>["details"];
export type FileInfo = Outputs["info"];
export type MediaDetails = Outputs["media"];
export type Sharing = Outputs["sharing"];
export type ActivityPage = Outputs["activity"];
export type ActivityEntry = ActivityPage["events"][number];
export type HashResult = Outputs["hash"];

const minute = 60_000;
const hour = 60 * minute;

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** A day as people read it: "Nov 14, 2026". */
const day = (at: number) =>
  new Date(at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

/** When something happened, briefly: "Just now", "5 min ago", "2 h ago", "Yesterday", "Nov 3". */
function when(at: number, now = Date.now()) {
  const elapsed = now - at;
  const then = new Date(at);
  const today = new Date(now);
  if (elapsed < minute) return "Just now";
  if (elapsed < hour) return `${Math.floor(elapsed / minute)} min ago`;
  if (sameDay(then, today)) return `${Math.floor(elapsed / hour)} h ago`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(then, yesterday)) return "Yesterday";
  return then.getFullYear() === today.getFullYear()
    ? then.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : day(at);
}

/** 24 s as "0:24", 3725 s as "1:02:05". */
function duration(seconds: number) {
  const whole = Math.max(0, Math.round(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** 16 000 000 b/s as "16 Mb/s", 256 000 as "256 kb/s". */
function bitrate(bitsPerSecond: number) {
  if (bitsPerSecond >= 1_000_000) {
    const value = bitsPerSecond / 1_000_000;
    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} Mb/s`;
  }
  return `${Math.round(bitsPerSecond / 1000)} kb/s`;
}

const codecNames: Record<string, string> = {
  h264: "H.264",
  hevc: "HEVC",
  vp8: "VP8",
  vp9: "VP9",
  av1: "AV1",
  mpeg4: "MPEG-4",
  prores: "ProRes",
  theora: "Theora",
  aac: "AAC",
  opus: "Opus",
  vorbis: "Vorbis",
  mp3: "MP3",
  flac: "FLAC",
  alac: "ALAC",
  ac3: "AC-3",
  eac3: "E-AC-3",
};

/** FFmpeg's codec name as people know it: "hevc" as "HEVC"; "pcm_s16le" as "PCM". */
const codec = (name: string) =>
  codecNames[name] ?? (name.startsWith("pcm_") ? "PCM" : name.toUpperCase());

/** "stereo" and 48 000 Hz as "Stereo, 48 kHz". */
function channels(layout: string | null, sampleRate: number | null) {
  const named = layout
    ? layout.charAt(0).toUpperCase() + layout.slice(1)
    : null;
  const rate = sampleRate ? `${Math.round(sampleRate / 100) / 10} kHz` : null;
  return [named, rate].filter(Boolean).join(", ") || null;
}

/** "1/250 s · f/8 · ISO 100", from what the camera recorded. */
function exposure(facts: {
  seconds: number | null;
  fNumber: number | null;
  iso: number | null;
}) {
  const shutter =
    facts.seconds === null
      ? null
      : facts.seconds >= 1
        ? `${Math.round(facts.seconds * 10) / 10} s`
        : `1/${Math.round(1 / facts.seconds)} s`;
  return (
    [
      shutter,
      facts.fNumber === null
        ? null
        : `f/${Math.round(facts.fNumber * 10) / 10}`,
      facts.iso === null ? null : `ISO ${facts.iso}`,
    ]
      .filter(Boolean)
      .join(" · ") || null
  );
}

/** A page size in points as people know it: "Letter, 8.5 × 11 in", "A4, 210 × 297 mm". */
function pageSize({ width, height }: { width: number; height: number }) {
  const near = (a: number, b: number) => Math.abs(a - b) < 2;
  const is = (w: number, h: number) =>
    (near(width, w) && near(height, h)) || (near(width, h) && near(height, w));
  const inches = (points: number) => Math.round((points / 72) * 100) / 100;
  const millimetres = (points: number) => Math.round((points / 72) * 25.4);
  if (is(612, 792)) return `Letter, ${inches(width)} × ${inches(height)} in`;
  if (is(612, 1008)) return `Legal, ${inches(width)} × ${inches(height)} in`;
  if (is(595.28, 841.89))
    return `A4, ${millimetres(width)} × ${millimetres(height)} mm`;
  if (is(419.53, 595.28))
    return `A5, ${millimetres(width)} × ${millimetres(height)} mm`;
  return `${inches(width)} × ${inches(height)} in`;
}

/** A photo's taken time, as its camera's clock showed it, without moving it to this time zone. */
function taken(at: { local: string; offset: string | null }) {
  const date = new Date(`${at.local}Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * "MP4" for "Beach day.mp4". Without an extension, what its first bytes showed: "Text" once its
 * preview read it as text (`text`), else "File".
 */
function typeOf(name: string, text: TextContent | undefined) {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1)
    return name.slice(dot + 1).toUpperCase();
  return text?.type === "text" ? "Text" : "File";
}

/** What the media itself measures, for the meta line: "1920 × 1080 · 0:24", "6 pages". */
function measure(media: MediaDetails | undefined) {
  switch (media?.kind) {
    case "video":
      return [
        media.width && media.height ? `${media.width} × ${media.height}` : null,
        media.duration === null ? null : duration(media.duration),
      ]
        .filter(Boolean)
        .join(" · ");
    case "audio":
      return media.duration === null ? null : duration(media.duration);
    case "image":
      return `${media.width} × ${media.height}`;
    case "pdf":
      return `${media.pages} ${media.pages === 1 ? "page" : "pages"}`;
    default:
      return null;
  }
}

/**
 * One line: type, size, and what the media measures. "MP4 · 48.2 MB · 1920 × 1080 · 0:24". `text`
 * is what the preview read of a text file, if anything (see `typeOf`).
 */
function metaLine(
  name: string,
  size: number | null,
  media: MediaDetails | undefined,
  text: TextContent | undefined,
) {
  return [
    typeOf(name, text),
    size === null ? null : ByteSize.format(size),
    measure(media),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** How a text file ends its lines: "LF", "CRLF", "CR", or "Mixed". Null without a line break. */
function lineEndings(text: string) {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf;
  const cr = (text.match(/\r/g)?.length ?? 0) - crlf;
  const kinds = [crlf && "CRLF", lf && "LF", cr && "CR"].filter(Boolean);
  if (kinds.length === 0) return null;
  return kinds.length > 1 ? "Mixed" : String(kinds[0]);
}

const encodings: Record<
  Extract<TextContent, { type: "text" }>["encoding"],
  string
> = {
  "utf-8": "UTF-8",
  "utf-16": "UTF-16",
  cp437: "Code page 437",
  "binary-plist": "Binary property list",
  other: "Not UTF-8",
};

/** How a text file's bytes encode its characters, as the details panel names it. */
const encoding = (name: keyof typeof encodings) => encodings[name];

const access = {
  read: "Can view",
  write: "Can edit",
  admin: "Can manage",
} as const;
const accessWords = { read: "view", write: "edit", admin: "manage" } as const;
const linkKind = { view: "view-only", download: "download" } as const;
const linkMode = (mode: string) =>
  mode === "view" ? linkKind.view : linkKind.download;
/** "a view-only link", or just "a link" where the history does not know its mode. */
const aLink = (mode: string | null) =>
  mode === null ? "a link" : `a ${linkMode(mode)} link`;

/** What an event did, after its actor: "renamed it from photo.jpg". */
function activityText(event: ActivityEntry["event"]) {
  switch (event.kind) {
    case "uploaded":
      return "uploaded it";
    case "replaced":
      return "replaced it with a new copy";
    case "edited":
      return "edited it";
    case "trashed":
      return "moved it to Trash";
    case "restored":
      return "restored it from Trash";
    case "version_restored":
      return "restored an earlier version";
    case "sharing_changed":
      return "changed its sharing";
    case "renamed":
      return `renamed it from ${event.from}`;
    case "moved":
      return event.from && event.to
        ? `moved it from ${event.from} to ${event.to}`
        : event.to
          ? `moved it to ${event.to}`
          : event.from
            ? `moved it from ${event.from}`
            : "moved it";
    case "copied":
      return event.from ? `copied it from ${event.from}` : "made a copy";
    case "access_added":
      return `gave ${event.subject} ${accessWords[event.permission]} access`;
    case "access_removed":
      return `removed ${event.subject}’s access`;
    case "link_created":
      return `created ${aLink(event.mode)}${LinkReach.fromItem(event.others)}`;
    case "link_updated":
      return `changed ${aLink(event.mode)}${LinkReach.fromItem(event.others)}`;
    case "link_removed":
      return `turned off ${aLink(event.mode)}${LinkReach.fromItem(event.others)}`;
    case "link_item_removed":
      return `removed it from ${aLink(event.mode)}`;
  }
}

function actorName(actor: ActivityEntry["actor"]) {
  switch (actor.kind) {
    case "you":
      return "You";
    case "person":
      return actor.name;
    case "link":
      return "Someone with an upload link";
  }
}

/**
 * A public link's facts: "Expires Dec 12 · Password · 3 of 10 opens", led by who made it when
 * someone else did: "By Sam · No expiry".
 */
function linkFacts(
  link: Extract<
    Extract<Sharing, { kind: "manager" }>["links"][number],
    { kind: "managed" }
  >,
  now = Date.now(),
) {
  const expiry =
    link.expiresAt === null
      ? "No expiry"
      : link.expiresAt <= now
        ? `Expired ${when(link.expiresAt, now)}`
        : `Expires ${new Date(link.expiresAt).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
          })}`;
  // Previews and page opens count as well as downloads.
  const count =
    link.maxDownloads === null
      ? link.downloadCount
        ? `${link.downloadCount} ${link.downloadCount === 1 ? "open" : "opens"}`
        : null
      : `${link.downloadCount} of ${link.maxDownloads} opens`;
  return [
    link.madeBy === null ? null : `By ${link.madeBy}`,
    expiry,
    link.passwordProtected ? "Password" : null,
    count,
  ].filter((part) => part !== null);
}

export const FileFacts = {
  when,
  day,
  duration,
  bitrate,
  codec,
  channels,
  exposure,
  pageSize,
  taken,
  typeOf,
  metaLine,
  lineEndings,
  encoding,
  access,
  linkMode,
  activityText,
  actorName,
  linkFacts,
} as const;
