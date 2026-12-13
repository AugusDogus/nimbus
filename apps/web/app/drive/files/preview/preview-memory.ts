import { useState } from "react";

/**
 * What the preview remembers on this device: whether the details panel is open, and which of
 * its sections are collapsed. A photo's place is never remembered. Storage can be unavailable
 * (a private window, blocked site data); the preview then starts from its defaults each time.
 */
export type PreviewPreference =
  | "details"
  | "section.details"
  | "section.sharing"
  | "section.activity";

const key = (name: PreviewPreference) => `nimbus.preview.${name}`;

export function readPreference(name: PreviewPreference, fallback: boolean) {
  try {
    const value = localStorage.getItem(key(name));
    return value === null ? fallback : value === "1";
  } catch {
    return fallback;
  }
}

function write(name: PreviewPreference, value: boolean) {
  try {
    localStorage.setItem(key(name), value ? "1" : "0");
  } catch {
    // Not remembered; the choice still holds while the preview is open.
  }
}

/** A remembered on or off choice, read once when the preview opens. */
export function useRemembered(name: PreviewPreference, fallback: boolean) {
  const [value, setValue] = useState(() => readPreference(name, fallback));
  const set = (next: boolean) => {
    setValue(next);
    write(name, next);
  };
  return [value, set] as const;
}
