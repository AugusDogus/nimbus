import type { ReactNode } from "react";

/**
 * A button on a toast, such as Undo. Choosing it runs `run` and closes the toast, unless it
 * `keepsToast`, as Details does: then the toast stays, with its other actions within reach,
 * its time held while the dialog it opened covers the page.
 */
export type ToastAction =
  | { label: string; run: () => void; keepsToast?: never }
  | { label: string; run: () => Promise<unknown>; keepsToast: true };

/** A toast as callers ask for it; the toast UI decides how it looks. */
export type ToastRequest = {
  title: ReactNode;
  /** `loading`: something still under way, shown until replaced or dismissed. */
  type?: "success" | "error" | "loading";
  actions?: readonly ToastAction[];
  /** Replaces the toast shown under the same id, such as a progress entry, instead of adding one. */
  id?: string;
};

type ToastOptions = Pick<ToastRequest, "actions">;

type Show = (request: ToastRequest) => void;
type Dismiss = (id: string) => void;

let ui: { show: Show; dismiss: Dismiss } | null = null;
const pending: ToastRequest[] = [];

function add(request: ToastRequest) {
  if (ui) ui.show(request);
  else pending.push(request);
}

/** Close the toast shown under `id`, or keep it from showing at all. */
export function dismissToast(id: string) {
  if (ui) ui.dismiss(id);
  else
    for (let index = pending.length - 1; index >= 0; index--)
      if (pending[index]?.id === id) pending.splice(index, 1);
}

/**
 * Shows a toast through the app's `Toaster`: `toast(message)`, or `toast.success(message)` and
 * `toast.error(message)` for an outcome, optionally with `actions` such as Undo. Callable from anywhere, including outside React. The
 * toast UI loads after the page, so toasts asked for before it has mounted wait here for it.
 */
export const toast = Object.assign(
  (title: ReactNode, options?: ToastOptions) => add({ title, ...options }),
  {
    success: (title: ReactNode, options?: ToastOptions) =>
      add({ title, type: "success", ...options }),
    error: (title: ReactNode, options?: ToastOptions) =>
      add({ title, type: "error", ...options }),
    /**
     * Something still under way, under `id`, until another toast with it or `dismissToast`,
     * with `actions` such as Cancel.
     */
    loading: (title: ReactNode, id: string, options?: ToastOptions) =>
      add({ title, type: "loading", id, ...options }),
  },
);

/**
 * Connects the mounted toast UI: shows the toasts that waited for it, in order, then each new
 * one as it is asked for. Returns the function that disconnects it again.
 */
export function connectToasts(
  next: Show,
  dismiss: Dismiss = () => undefined,
): () => void {
  const connected = { show: next, dismiss };
  ui = connected;
  for (const request of pending.splice(0)) next(request);
  return () => {
    if (ui === connected) ui = null;
  };
}

/** Where the toasts shown sit at rest, in window coordinates; `null` while none show. */
export type ToastArea = { top: number; left: number; right: number };

let area: ToastArea | null = null;
const areaListeners = new Set<() => void>();

/**
 * Where the toast stack covers the page, which the toast UI reports as toasts come and go: lists
 * keep room below their last row for it (see `useVirtualRows`), so no item ends up under a toast.
 */
export const ToastStack = {
  area: (): ToastArea | null => area,
  subscribe(listener: () => void) {
    areaListeners.add(listener);
    return () => {
      areaListeners.delete(listener);
    };
  },
  report(next: ToastArea | null) {
    area = next;
    for (const listener of areaListeners) listener();
  },
} as const;
