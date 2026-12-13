import { type RefObject, useLayoutEffect, useState } from "react";
import { trpcClient } from "@/lib/trpc";

const pending = new Map<string, Promise<void>>();
const api = trpcClient.details;
type Listening = Awaited<ReturnType<typeof api.listening.query>>;

/** One writer per open book. A quick reopen waits for the closing save. */
function writer(
  path: string,
  initial: Listening,
  notify: (message: string) => void,
) {
  let saved = initial;
  let queued: Listening | undefined;
  let writing = false;
  let conflict = false;
  async function drain() {
    while (queued) {
      const next = queued;
      queued = undefined;
      if (
        next.positionMs === saved.positionMs &&
        next.speed === saved.speed &&
        next.bookmarks === saved.bookmarks
      )
        continue;
      try {
        const revision = await api.saveListening.mutate({
          ...next,
          path,
          revision: saved.revision,
        });
        if (revision === null) {
          conflict = true;
          notify(
            "This book or its progress changed elsewhere. Reopen it to sync again.",
          );
          break;
        }
        saved = { ...next, revision };
        notify("");
      } catch {
        notify(
          "Progress could not sync. Check your connection and pause to retry.",
        );
        break;
      }
    }
    writing = false;
    pending.delete(path);
  }
  return (next: Listening) => {
    if (conflict) return;
    queued = next;
    if (writing) return;
    writing = true;
    const work = drain();
    if (writing) pending.set(path, work);
  };
}

function resume(player: HTMLAudioElement, initial: Listening) {
  // Never send an already playing listener back to a delayed resume point.
  if (
    player.paused &&
    player.currentTime === 0 &&
    initial.positionMs > 0 &&
    (!Number.isFinite(player.duration) ||
      initial.positionMs < player.duration * 1000)
  ) {
    player.currentTime = initial.positionMs / 1000;
  }
  if (player.playbackRate === 1) player.playbackRate = initial.speed / 100;
}

export function useListening(
  element: RefObject<HTMLAudioElement | null>,
  path: string | undefined,
) {
  const [message, setMessage] = useState("");
  const [marks, setMarks] = useState<readonly number[]>([]);
  const [edit, setEdit] = useState<((marks: readonly number[]) => void) | null>(
    null,
  );
  useLayoutEffect(() => {
    const audio = element.current;
    if (!audio || !path) return;
    const controller = new AbortController();
    const { signal } = controller;
    let flush: (() => void) | undefined;
    async function open(player: HTMLAudioElement, key: string) {
      await pending.get(key);
      if (signal.aborted) return;
      const initial = await api.listening.query({ path: key }, { signal });
      if (signal.aborted) return;
      resume(player, initial);
      let bookmarks = initial.bookmarks;
      setMarks(bookmarks);
      const save = writer(key, initial, (message) => {
        if (!signal.aborted) setMessage(message);
      });
      let last = Date.now();
      const commit = () => {
        last = Date.now();
        save({
          ...initial,
          positionMs: player.ended ? 0 : Math.round(player.currentTime * 1000),
          speed: Math.round(player.playbackRate * 100),
          bookmarks,
        });
      };
      flush = commit;
      setEdit(() => (next: readonly number[]) => {
        bookmarks = next;
        setMarks(next);
        commit();
      });
      player.addEventListener("pause", commit, { signal });
      player.addEventListener("ended", commit, { signal });
      player.addEventListener("seeked", commit, { signal });
      player.addEventListener("ratechange", commit, { signal });
      player.addEventListener(
        "timeupdate",
        () => {
          if (!player.paused && Date.now() - last >= 12000) commit();
        },
        { signal },
      );
      document.addEventListener(
        "visibilitychange",
        () => {
          if (document.hidden) commit();
        },
        { signal },
      );
    }
    void open(audio, path).catch(() => {
      if (!signal.aborted)
        setMessage(
          "Could not load your place or bookmarks. Reopen this book to sync.",
        );
    });
    return () => {
      controller.abort();
      flush?.();
    };
  }, [element, path]);
  return { marks, edit, message };
}
