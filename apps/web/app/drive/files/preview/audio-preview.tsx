import {
  BookOpen,
  Music,
  Moon,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { BookNavigation } from "./book-navigation";
import { useAudioSession, useSleepTimer } from "./audio-session";
import { useListening } from "./use-listening";
import { FileFacts, type MediaDetails } from "./file-facts";
import type { FileEntry } from "../types";

export const audioVersion = (entry: FileEntry) =>
  JSON.stringify([entry.path, entry.mtime, entry.size]);

function create(url: string) {
  const audio = new Audio();
  audio.preload = "metadata";
  audio.src = url;
  return audio;
}

function release(audio: HTMLAudioElement) {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

// Adopt the actual media element on open. A separate fetch would download the headers twice.
let pending:
  | { version: string; audio: HTMLAudioElement; timer: number }
  | undefined;
function take(version: string) {
  if (!pending) return;
  const warm = pending;
  pending = undefined;
  window.clearTimeout(warm.timer);
  if (warm.version === version && !warm.audio.error) return warm.audio;
  release(warm.audio);
}

export function warmAudio(entry: FileEntry, url: string) {
  const version = audioVersion(entry);
  if (pending?.version === version) return;
  const connection =
    "connection" in navigator ? navigator.connection : undefined;
  if (
    connection &&
    typeof connection === "object" &&
    "saveData" in connection &&
    connection.saveData
  )
    return;
  const audio = take(version) ?? create(url);
  const timer = window.setTimeout(() => {
    if (pending?.audio === audio) {
      pending = undefined;
      release(audio);
    }
  }, 10_000);
  pending = { version, audio, timer };
}

const emptyChapters: readonly never[] = [];

/** Show the indexed length while the browser reads its own seek table. Never autoplay. */
export function AudioPreview({
  url,
  entry,
  media,
}: {
  url: string;
  entry: FileEntry;
  media: Extract<MediaDetails, { kind: "audio" }> | undefined;
}) {
  const version = audioVersion(entry);
  const [failed, setFailed] = useState(false);
  const element = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const [missingArt, setMissingArt] = useState(false);
  const duration = length ?? media?.duration ?? null;
  const tags = media?.tags;
  const chapters = tags?.chapters ?? emptyChapters;
  const index = chapters.findLastIndex((c) => c.start <= elapsed);
  const chapter = chapters[index];
  const book =
    chapters.length > 0 || tags?.audiobook || /\.m4b$/i.test(entry.name);
  const title = tags?.title ?? entry.name;
  const cover =
    tags?.cover && !missingArt
      ? `/api/files/thumbnail?cover=1&path=${encodeURIComponent(entry.path)}`
      : undefined;
  useLayoutEffect(() => {
    const player = take(version) ?? create(url);
    element.current = player;
    const events = new AbortController();
    const { signal } = events;
    const updateLength = () =>
      setLength(Number.isFinite(player.duration) ? player.duration : null);
    updateLength();
    player.addEventListener("durationchange", updateLength, { signal });
    player.addEventListener(
      "timeupdate",
      () => setElapsed(player.currentTime),
      { signal },
    );
    player.addEventListener("seeking", () => setElapsed(player.currentTime), {
      signal,
    });
    player.addEventListener("play", () => setPlaying(true), { signal });
    player.addEventListener("pause", () => setPlaying(false), { signal });
    player.addEventListener("ratechange", () => setRate(player.playbackRate), {
      signal,
    });
    player.addEventListener(
      "volumechange",
      () => {
        setVolume(player.volume);
        setMuted(player.muted);
      },
      { signal },
    );
    player.addEventListener("error", () => setFailed(true), { signal });
    return () => {
      events.abort();
      element.current = null;
      player.pause();
      // Preserve currentTime until the listening effect has flushed its final position.
      queueMicrotask(() => release(player));
    };
  }, [url, version]);

  const listening = useListening(element, book ? entry.path : undefined);
  const { timer, setTimer } = useSleepTimer(element);
  useAudioSession(
    element,
    chapter?.title ?? title,
    tags?.artist ?? "",
    book ? title : (tags?.album ?? ""),
    cover,
    chapters,
  );

  const toggle = () => {
    const audio = element.current;
    if (!audio) return;
    if (!audio.paused) audio.pause();
    else
      void audio.play().catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError"))
          setFailed(true);
      });
  };
  const seek = (seconds: number) => {
    const audio = element.current;
    if (!audio) return;
    audio.currentTime = Math.max(0, Math.min(seconds, duration ?? Infinity));
    setElapsed(audio.currentTime);
  };
  if (failed)
    return (
      <p
        role="alert"
        className="m-auto max-w-sm text-center text-sm text-muted-foreground"
      >
        The browser could not play this audio. Download it to open it on your
        device.
      </p>
    );
  const time = FileFacts.duration(Math.floor(elapsed));
  const silent = muted || volume === 0;
  const Icon = book ? BookOpen : Music;
  const play = (
    <Button
      size="icon"
      className="size-11 shrink-0"
      aria-label={playing ? "Pause" : "Play"}
      onClick={toggle}
    >
      {playing ? <Pause /> : <Play />}
    </Button>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center overflow-y-auto p-2">
      <div
        data-audio-player=""
        role="group"
        aria-label="Audio player"
        className="my-auto w-full max-w-lg rounded-2xl border bg-card p-4 shadow-sm sm:p-6"
      >
        <div className="flex items-center gap-4">
          {cover ? (
            <img
              src={cover}
              alt=""
              onError={() => setMissingArt(true)}
              className="size-20 shrink-0 rounded-lg object-contain shadow-sm sm:size-24"
            />
          ) : (
            <div className="grid size-16 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
              <Icon className="size-7" />
            </div>
          )}
          <div className="min-w-0">
            <h2 className="line-clamp-2 text-base font-semibold text-balance [overflow-wrap:anywhere] sm:text-lg">
              {title}
            </h2>
            {tags?.artist && (
              <p className="mt-1 truncate text-sm text-muted-foreground">
                {tags.artist}
              </p>
            )}
            {!book && tags?.album && tags.album !== title && (
              <p className="truncate text-sm text-muted-foreground">
                {tags.album}
              </p>
            )}
          </div>
        </div>
        {chapter && (
          <div className="mt-5">
            <div className="flex justify-between gap-2 text-xs tabular-nums text-muted-foreground">
              <span>
                Chapter {index + 1} of {chapters.length}
              </span>
              <span>
                {FileFacts.duration(Math.max(0, chapter.end - elapsed))} left
              </span>
            </div>
            <p className="mt-1 text-sm font-medium [overflow-wrap:anywhere]">
              {chapter.title}
            </p>
            <progress
              className="mt-2 block h-1 w-full overflow-hidden rounded-full accent-primary"
              aria-label="Chapter progress"
              max={chapter.end - chapter.start}
              value={Math.min(chapter.end, elapsed) - chapter.start}
            />
          </div>
        )}
        <div className="relative mt-2">
          <input
            type="range"
            aria-label="Playback position"
            aria-valuetext={time}
            min={0}
            max={duration ?? 0}
            step="any"
            disabled={!duration}
            value={elapsed}
            className="block h-11 w-full cursor-pointer accent-primary"
            onChange={(event) => seek(event.currentTarget.valueAsNumber)}
          />
          {duration && chapters.length > 1 ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-2 top-1/2"
            >
              {chapters.slice(1).map((c) => (
                <span
                  key={c.start}
                  className="absolute h-2 w-px -translate-y-1/2 bg-card"
                  style={{ left: `${(100 * c.start) / duration}%` }}
                />
              ))}
            </div>
          ) : null}
        </div>
        <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
          <span>{time}</span>
          {book && duration ? (
            <span>
              {Math.min(100, Math.floor((100 * elapsed) / duration))}%
            </span>
          ) : null}
          <span>{duration === null ? null : FileFacts.duration(duration)}</span>
        </div>
        {book && (
          <div className="mt-2 flex items-center justify-center gap-1 sm:gap-4">
            {chapters.length > 0 && (
              <Button
                variant="ghost"
                size="icon"
                className="size-11"
                aria-label="Previous chapter"
                disabled={index <= 0}
                onClick={() => seek(chapters[index - 1].start)}
              >
                <SkipBack />
              </Button>
            )}
            <Button
              variant="ghost"
              className="h-11 px-2 tabular-nums"
              aria-label="Back 15 seconds"
              onClick={() => seek(elapsed - 15)}
            >
              <RotateCcw className="size-4" />
              15
            </Button>
            {play}
            <Button
              variant="ghost"
              className="h-11 px-2 tabular-nums"
              aria-label="Forward 15 seconds"
              onClick={() => seek(elapsed + 15)}
            >
              15
              <RotateCw className="size-4" />
            </Button>
            {chapters.length > 0 && (
              <Button
                variant="ghost"
                size="icon"
                className="size-11"
                aria-label="Next chapter"
                disabled={index + 1 >= chapters.length}
                onClick={() => seek(chapters[index + 1].start)}
              >
                <SkipForward />
              </Button>
            )}
          </div>
        )}
        <div className="mt-2 flex items-center gap-1">
          {!book && play}
          <select
            aria-label="Playback speed"
            value={rate}
            className="h-11 cursor-pointer rounded-md bg-card px-1 text-sm tabular-nums"
            onChange={(event) => {
              if (element.current)
                element.current.playbackRate = Number(
                  event.currentTarget.value,
                );
            }}
          >
            {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((speed) => (
              <option key={speed} value={speed}>
                {speed}×
              </option>
            ))}
          </select>
          {book && (
            <label className="flex min-w-0 items-center gap-1 text-sm">
              <Moon className="size-4 shrink-0" />
              <select
                aria-label="Sleep timer"
                className="h-11 min-w-0 cursor-pointer rounded-md bg-card"
                value={
                  timer?.kind === "minutes"
                    ? timer.minutes
                    : (timer?.kind ?? "off")
                }
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value === "off") setTimer(null);
                  else if (value === "chapter" && chapter)
                    setTimer({ kind: "chapter", end: chapter.end });
                  else
                    setTimer({
                      kind: "minutes",
                      minutes: Number(value),
                      end: Date.now() + Number(value) * 60000,
                    });
                }}
              >
                <option value="off">Sleep off</option>
                {chapter && <option value="chapter">Chapter end</option>}
                {[15, 30, 60].map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes} min
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto size-11 shrink-0"
            aria-label={silent ? "Unmute" : "Mute"}
            onClick={() => {
              const audio = element.current;
              if (!audio) return;
              if (volume === 0) audio.volume = 1;
              audio.muted = !silent;
            }}
          >
            {silent ? <VolumeX /> : <Volume2 />}
          </Button>
          <input
            type="range"
            aria-label="Volume"
            min={0}
            max={1}
            step={0.01}
            value={muted ? 0 : volume}
            className="h-11 w-1/4 min-w-0 max-w-28 cursor-pointer accent-primary"
            onChange={(event) => {
              const audio = element.current;
              if (audio) {
                audio.volume = event.currentTarget.valueAsNumber;
                audio.muted = false;
              }
            }}
          />
        </div>
        {book && (
          <BookNavigation
            chapters={chapters}
            index={index}
            elapsed={elapsed}
            seek={seek}
            listening={listening}
          />
        )}
      </div>
    </div>
  );
}
