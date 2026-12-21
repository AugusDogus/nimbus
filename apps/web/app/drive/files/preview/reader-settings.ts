import { useState } from "react";

/** The page's colors: the app's own card, or a reader's fixed palette. */
export type PageTheme = "nimbus" | "light" | "sepia" | "dark";
export type PageLayout = "paginated" | "scrolled";

/** How books read on this device: text size in percent, page colors and layout. */
export type ReaderSettings = {
  size: number;
  theme: PageTheme;
  layout: PageLayout;
};

const minSize = 70;
const maxSize = 200;
const step = 10;
const fallback: ReaderSettings = {
  size: 100,
  theme: "nimbus",
  layout: "paginated",
};
const key = "nimbus.reader.settings";

const palettes: Record<
  Exclude<PageTheme, "nimbus">,
  {
    page: string;
    ink: string;
    muted: string;
    line: string;
    link: string;
    dark: boolean;
  }
> = {
  light: {
    page: "#fbf8f3",
    ink: "#1f1b16",
    muted: "#80766b",
    line: "#e7e0d5",
    link: "#9d174d",
    dark: false,
  },
  sepia: {
    page: "#f3e9d4",
    ink: "#4f3d2a",
    muted: "#8a7458",
    line: "#e2d4b8",
    link: "#8a3a12",
    dark: false,
  },
  dark: {
    page: "#111013",
    ink: "#d8d3dc",
    muted: "#8d8494",
    line: "#25222a",
    link: "#f9a8d4",
    dark: true,
  },
};

const isTheme = (value: unknown): value is PageTheme =>
  value === "nimbus" ||
  value === "light" ||
  value === "sepia" ||
  value === "dark";
const isLayout = (value: unknown): value is PageLayout =>
  value === "paginated" || value === "scrolled";

/** The settings stored on this device, or the defaults where storage is unavailable or odd. */
function read(): ReaderSettings {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (typeof stored !== "object" || stored === null) return fallback;
    const size = "size" in stored ? stored.size : undefined;
    const theme = "theme" in stored ? stored.theme : undefined;
    const layout = "layout" in stored ? stored.layout : undefined;
    return {
      size:
        typeof size === "number" && Number.isInteger(size)
          ? Math.min(maxSize, Math.max(minSize, size))
          : fallback.size,
      theme: isTheme(theme) ? theme : fallback.theme,
      layout: isLayout(layout) ? layout : fallback.layout,
    };
  } catch {
    return fallback;
  }
}

function write(settings: ReaderSettings) {
  try {
    localStorage.setItem(key, JSON.stringify(settings));
  } catch {
    // Not remembered; the settings still hold while the book is open.
  }
}

/** The settings, read once when the reader opens, and a setter that remembers them. */
export function useReaderSettings() {
  const [settings, setSettings] = useState(read);
  const set = (next: ReaderSettings) => {
    setSettings(next);
    write(next);
  };
  return [settings, set] as const;
}

export const ReaderSettings = {
  minSize,
  maxSize,
  read,
  /** One step larger (1) or smaller (-1), within the limits. */
  resize: (settings: ReaderSettings, direction: 1 | -1): ReaderSettings => ({
    ...settings,
    size: Math.min(
      maxSize,
      Math.max(minSize, settings.size + direction * step),
    ),
  }),
  /** A palette's colors, or null for the app's own, which follow its theme. */
  colors: (theme: PageTheme) => (theme === "nimbus" ? null : palettes[theme]),
} as const;
