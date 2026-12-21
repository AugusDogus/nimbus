import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { trpcClient } from "@/lib/trpc";

const api = trpcClient.details;
type Saved = Awaited<ReturnType<typeof api.reading.query>>;

/** Where a reader is in a book: its CFI, how far through, and the chapter's title. */
export type ReadingPlace = {
  location: string;
  fraction: number;
  chapter: string | null;
};

/**
 * Where a reader's place is kept: on the server for this signed-in account and file, so it
 * follows them to other devices, or nowhere, as for a public link's visitors.
 */
export type PlaceStore = { kind: "account"; path: string } | { kind: "none" };

export type Reading =
  | { status: "loading" }
  | {
      status: "ready";
      /** The place to open at, or null to start at the beginning. */
      opened: ReadingPlace | null;
      /** The latest place, read here or saved earlier. */
      latest: ReadingPlace | null;
      /** A problem saving, shown with the reader's controls, or "". */
      message: string;
      move: (place: ReadingPlace) => void;
      /** Saves the latest place now, as stopping or leaving the book does. */
      flush: () => void;
    };

const queryKey = (path: string) => ["details", "reading", path] as const;

const placeOf = (saved: Saved): ReadingPlace | null =>
  saved.location === null
    ? null
    : {
        location: saved.location,
        fraction: saved.fraction,
        chapter: saved.chapter,
      };

/** One writer per open book: saves in order, and stops at a conflict with another device. */
function writer(
  path: string,
  initial: Saved,
  notify: (message: string) => void,
) {
  let current = initial;
  let queued: ReadingPlace | undefined;
  let writing = false;
  let conflict = false;
  async function drain() {
    while (queued) {
      const next = queued;
      queued = undefined;
      if (
        next.location === current.location &&
        next.chapter === current.chapter
      )
        continue;
      try {
        const revision = await api.saveReading.mutate({
          path,
          version: current.version,
          revision: current.revision,
          ...next,
        });
        if (revision === null) {
          conflict = true;
          notify(
            "Your place in this book changed on another device or the book was replaced, so it is no longer saved here. Reopen the book to continue from the saved place.",
          );
          break;
        }
        current = { ...current, ...next, revision };
        notify("");
      } catch {
        notify(
          "Your place could not be saved, because Nimbus could not reach the server. Turn a page to try again.",
        );
        break;
      }
    }
    writing = false;
  }
  return (next: ReadingPlace) => {
    if (conflict) return;
    queued = next;
    if (writing) return;
    writing = true;
    void drain();
  };
}

/** How long a page stays before its place is saved; stopping or leaving saves at once. */
const SAVE_DELAY_MS = 1500;

/** The reader's place in the book at `store`, loaded first, then saved as it moves. */
export function useReading(store: PlaceStore): Reading {
  const path = store.kind === "account" ? store.path : null;
  const saved = useQuery({
    queryKey: queryKey(path ?? ""),
    queryFn: () => api.reading.query({ path: path ?? "" }),
    enabled: path !== null,
    // Each open asks again: another device may have moved on since.
    staleTime: 0,
    // A refetch while a save is on its way would start the next one from an older revision.
    refetchOnWindowFocus: false,
    retry: false,
  });
  const [latest, setLatest] = useState<ReadingPlace | null | undefined>();
  const [message, setMessage] = useState("");
  const pending = useRef<{ place: ReadingPlace; timer: number } | null>(null);
  const initial = saved.data;
  // The place opened at is the one loaded first: a later save must not move an open book.
  const [opened, setOpened] = useState<{ place: ReadingPlace | null } | null>(
    null,
  );
  if (
    opened === null &&
    (path === null || initial !== undefined || saved.isError)
  )
    setOpened({ place: initial ? placeOf(initial) : null });

  // A writer per answer from the server, which starts from the revision it read.
  const save = useMemo(
    () =>
      path === null || initial === undefined
        ? null
        : writer(path, initial, setMessage),
    [path, initial],
  );

  const flush = useMemo(
    () => () => {
      const waiting = pending.current;
      if (!waiting) return;
      window.clearTimeout(waiting.timer);
      pending.current = null;
      save?.(waiting.place);
    },
    [save],
  );

  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      flush();
    };
  }, [flush]);

  if (opened === null) return { status: "loading" };
  return {
    status: "ready",
    opened: opened.place,
    latest: latest === undefined ? (initial ? placeOf(initial) : null) : latest,
    message: saved.isError
      ? "Your saved place could not be loaded, so the book opens at its start and your place is not saved. Reopen the book to try again."
      : message,
    move: (place) => {
      setLatest(place);
      if (!save) return;
      if (pending.current) window.clearTimeout(pending.current.timer);
      pending.current = {
        place,
        timer: window.setTimeout(flush, SAVE_DELAY_MS),
      };
    },
    flush,
  };
}
