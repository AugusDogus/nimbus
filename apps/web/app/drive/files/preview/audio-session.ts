import { type RefObject, useEffect, useState } from "react";
import type { AudioTags } from "@/server/contracts/media";

export function useSleepTimer(element: RefObject<HTMLAudioElement | null>) {
  const [timer, setTimer] = useState<
    | { kind: "chapter"; end: number }
    | { kind: "minutes"; end: number; minutes: number }
    | null
  >(null);
  useEffect(() => {
    const audio = element.current;
    if (!audio || !timer) return;
    const finish = () => {
      audio.pause();
      setTimer(null);
    };
    const check = () => {
      if (
        timer.kind === "chapter"
          ? audio.currentTime >= timer.end
          : Date.now() >= timer.end
      )
        finish();
    };
    const timeout =
      timer.kind === "minutes"
        ? window.setTimeout(finish, Math.max(0, timer.end - Date.now()))
        : undefined;
    audio.addEventListener("timeupdate", check);
    audio.addEventListener("ended", finish);
    return () => {
      window.clearTimeout(timeout);
      audio.removeEventListener("timeupdate", check);
      audio.removeEventListener("ended", finish);
    };
  }, [element, timer]);
  return { timer, setTimer };
}

export function useAudioSession(
  element: RefObject<HTMLAudioElement | null>,
  title: string,
  artist: string,
  album: string,
  cover: string | undefined,
  chapters: AudioTags["chapters"],
) {
  useEffect(() => {
    const audio = element.current;
    if (
      !audio ||
      !navigator.mediaSession ||
      typeof MediaMetadata === "undefined"
    )
      return;
    const session = navigator.mediaSession;
    session.metadata = new MediaMetadata({
      title,
      artist,
      album,
      artwork: cover ? [{ src: cover, type: "image/webp" }] : [],
    });
    return () => {
      session.metadata = null;
    };
  }, [element, title, artist, album, cover]);
  useEffect(() => {
    const audio = element.current;
    if (!audio || !navigator.mediaSession) return;
    const session = navigator.mediaSession;
    const actions: MediaSessionAction[] = [];
    const handle = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler,
    ) => {
      try {
        session.setActionHandler(action, handler);
        actions.push(action);
      } catch {
        // Browsers expose different subsets of Media Session actions.
      }
    };
    function seek(player: HTMLAudioElement, time: number) {
      if (Number.isFinite(player.duration))
        player.currentTime = Math.min(player.duration, Math.max(0, time));
    }
    handle("play", () => {
      void audio.play().catch(() => {
        session.playbackState = "paused";
      });
    });
    handle("pause", () => audio.pause());
    handle("seekto", (event) => {
      if (event.seekTime !== undefined) seek(audio, event.seekTime);
    });
    handle("seekforward", (event) =>
      seek(audio, audio.currentTime + (event.seekOffset ?? 15)),
    );
    handle("seekbackward", (event) =>
      seek(audio, audio.currentTime - (event.seekOffset ?? 15)),
    );
    if (chapters.length) {
      handle("previoustrack", () => {
        const index = chapters.findLastIndex(
          (c) => c.start <= audio.currentTime,
        );
        seek(audio, chapters[index - 1]?.start ?? 0);
      });
      handle("nexttrack", () => {
        const next = chapters.find((c) => c.start > audio.currentTime);
        if (next) seek(audio, next.start);
      });
    }
    const update = () => {
      session.playbackState = audio.paused ? "paused" : "playing";
      if (Number.isFinite(audio.duration) && audio.duration > 0)
        session.setPositionState?.({
          duration: audio.duration,
          position: Math.min(audio.duration, Math.max(0, audio.currentTime)),
          playbackRate: audio.playbackRate,
        });
    };
    const events = new AbortController();
    for (const event of [
      "play",
      "pause",
      "seeked",
      "durationchange",
      "ratechange",
    ])
      audio.addEventListener(event, update, { signal: events.signal });
    update();
    return () => {
      events.abort();
      for (const name of actions) session.setActionHandler(name, null);
      session.playbackState = "none";
      session.setPositionState?.();
    };
  }, [element, chapters]);
}
