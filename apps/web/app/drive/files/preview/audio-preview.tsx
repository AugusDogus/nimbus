import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FileFacts } from "./file-facts";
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

/** Show the indexed length while the browser reads its own seek table. Never autoplay. */
export function AudioPreview({
  url,
  entry,
  duration: indexedDuration,
}: {
  url: string;
  entry: FileEntry;
  duration: number | null;
}) {
  const version = audioVersion(entry);
  const [failed, setFailed] = useState(false);
  const player = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const duration = length ?? indexedDuration;
  useLayoutEffect(() => {
    const audio = take(version) ?? create(url);
    player.current = audio;
    const updateLength = () =>
      setLength(Number.isFinite(audio.duration) ? audio.duration : null);
    updateLength();
    const events = new AbortController();
    const { signal } = events;
    audio.addEventListener("durationchange", updateLength, { signal });
    audio.addEventListener("timeupdate", () => setElapsed(audio.currentTime), {
      signal,
    });
    audio.addEventListener("play", () => setPlaying(true), { signal });
    audio.addEventListener("pause", () => setPlaying(false), { signal });
    audio.addEventListener(
      "volumechange",
      () => {
        setVolume(audio.volume);
        setMuted(audio.muted);
      },
      { signal },
    );
    audio.addEventListener("error", () => setFailed(true), { signal });
    return () => {
      player.current = null;
      events.abort();
      release(audio);
    };
  }, [url, version]);

  const toggle = () => {
    const audio = player.current;
    if (!audio) return;
    if (!audio.paused) audio.pause();
    else
      void audio.play().catch((error: unknown) => {
        if (
          player.current === audio &&
          !(error instanceof DOMException && error.name === "AbortError")
        )
          setFailed(true);
      });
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
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-3">
      <div
        role="group"
        aria-label="Audio player"
        className="w-full max-w-xl rounded-2xl border bg-card px-5 py-4 shadow-sm"
      >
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
          onChange={(event) => {
            const seconds = event.currentTarget.valueAsNumber;
            if (player.current) player.current.currentTime = seconds;
            setElapsed(seconds);
          }}
        />
        <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
          <span>{time}</span>
          <span>{duration === null ? null : FileFacts.duration(duration)}</span>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <Button
            size="icon"
            className="size-11 shrink-0"
            aria-label={playing ? "Pause" : "Play"}
            onClick={toggle}
          >
            {playing ? <Pause /> : <Play />}
          </Button>
          <select
            aria-label="Playback speed"
            defaultValue="1"
            className="h-11 cursor-pointer rounded-md bg-card px-1 text-sm tabular-nums"
            onChange={(event) => {
              if (player.current)
                player.current.playbackRate = Number(event.currentTarget.value);
            }}
          >
            {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((rate) => (
              <option key={rate} value={rate}>
                {rate}×
              </option>
            ))}
          </select>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto size-11 shrink-0"
            aria-label={silent ? "Unmute" : "Mute"}
            onClick={() => {
              const audio = player.current;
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
              if (!player.current) return;
              player.current.volume = event.currentTarget.valueAsNumber;
              player.current.muted = false;
            }}
          />
        </div>
      </div>
    </div>
  );
}
