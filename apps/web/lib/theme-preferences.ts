import * as z from "zod/mini";
import { BuiltInThemes } from "./built-in-themes";
import {
  importedThemeSchema,
  type ThemeResult,
  type VsCodeTheme,
} from "./vscode-theme";

export const themeStorageKey = "nimbus-themes-v1";
/** The account whose server copy `themeStorageKey` mirrors; absent before themes synced. */
export const themeOwnerStorageKey = "nimbus-themes-owner";
export const themeStyleId = "nimbus-custom-themes";
const schema = z
  .object({
    version: z.literal(1),
    themes: z.array(importedThemeSchema).check(z.maxLength(100)),
    light: z.nullable(z.string()),
    dark: z.nullable(z.string()),
  })
  .check(
    z.superRefine((value, context) => {
      if (
        new Set(
          [...BuiltInThemes.all, ...value.themes].map((theme) => theme.id),
        ).size !==
        value.themes.length + BuiltInThemes.all.length
      ) {
        context.addIssue({ code: "custom", message: "Duplicate theme IDs" });
      }
      for (const mode of ["light", "dark"] as const) {
        if (
          value[mode] !== null &&
          ![...BuiltInThemes.all, ...value.themes].some(
            (theme) => theme.id === value[mode] && theme.appearance === mode,
          )
        ) {
          context.addIssue({
            code: "custom",
            message: "Selected theme is missing or has the wrong appearance",
          });
        }
      }
    }),
  );

export type ThemePreferences = z.infer<typeof schema>;
const empty: ThemePreferences = {
  version: 1,
  themes: [],
  light: null,
  dark: null,
};

function parse(raw: string | null): ThemeResult<ThemePreferences> {
  if (raw === null) return { ok: true, value: empty };
  try {
    const value: unknown = JSON.parse(raw);
    const result = schema.safeParse(value);
    if (result.success) return { ok: true, value: result.data };
  } catch {
    /* Report corrupt storage without overwriting it. */
  }
  return {
    ok: false,
    error:
      "Saved themes could not be read. Reload Nimbus or reset saved themes in Appearance. The stored data has not been overwritten.",
  };
}

function install(
  current: ThemePreferences,
  themes: VsCodeTheme[],
): ThemeResult<ThemePreferences> {
  // Re-imports get separate entries, preserving existing user choices. Themes the account has
  // already, by id, are the same install arriving again: resent by a page that heard no answer,
  // or brought first by the browser's copy when it synced. They are not added twice.
  const installed = new Set(current.themes.map((theme) => theme.id));
  const next = {
    ...current,
    themes: [
      ...current.themes,
      ...themes.filter((theme) => !installed.has(theme.id)),
    ],
  };
  const result = schema.safeParse(next);
  return result.success
    ? { ok: true, value: result.data }
    : {
        ok: false,
        error:
          "These themes could not be saved. Nimbus supports up to 100 saved themes. Remove an unused theme and try again. Existing themes are unchanged.",
      };
}

function select(
  current: ThemePreferences,
  appearance: "light" | "dark",
  id: string | null,
): ThemePreferences {
  return { ...current, [appearance]: id };
}

function remove(current: ThemePreferences, id: string): ThemePreferences {
  return {
    ...current,
    themes: current.themes.filter((theme) => theme.id !== id),
    light: current.light === id ? null : current.light,
    dark: current.dark === id ? null : current.dark,
  };
}

function resolve(current: ThemePreferences, mode: "light" | "dark") {
  return [...BuiltInThemes.all, ...current.themes].find(
    (entry) => entry.id === current[mode] && entry.appearance === mode,
  );
}

/**
 * One change to an account's themes, applied to the server's copy, never a whole replacement.
 * The server validates it (server/appearance/color-themes.ts); pages that load this module
 * carry no schema for it.
 */
export type ThemeChange =
  | { kind: "install"; themes: VsCodeTheme[] }
  | { kind: "select"; appearance: "light" | "dark"; id: string | null }
  | { kind: "remove"; id: string }
  | { kind: "reset" };

const invalidSelection: ThemeResult<ThemePreferences> = {
  ok: false,
  error:
    "The theme selection is invalid. Reload and choose an installed theme. Existing themes are unchanged.",
};

/** `change` applied to `current`. Installing selects one variant per appearance it brings. */
function apply(
  current: ThemePreferences,
  change: ThemeChange,
): ThemeResult<ThemePreferences> {
  switch (change.kind) {
    case "install": {
      const installed = install(current, change.themes);
      if (!installed.ok) return installed;
      let next = installed.value;
      for (const mode of ["light", "dark"] as const) {
        const variant = change.themes.find(
          (theme) => theme.appearance === mode,
        );
        if (variant) next = select(next, mode, variant.id);
      }
      return { ok: true, value: next };
    }
    case "select": {
      const result = schema.safeParse(
        select(current, change.appearance, change.id),
      );
      return result.success
        ? { ok: true, value: result.data }
        : invalidSelection;
    }
    case "remove":
      return { ok: true, value: remove(current, change.id) };
    case "reset":
      return { ok: true, value: empty };
  }
}

function css(current: ThemePreferences): string {
  return (["light", "dark"] as const)
    .map((mode) => {
      const theme = resolve(current, mode);
      if (!theme) return "";
      return `:root.${mode}{${Object.entries(theme.colors)
        .map(([key, color]) => `--${key}:${color};`)
        .join("")}}`;
    })
    .join("");
}

export const ThemePreferences = {
  empty,
  parse,
  install,
  select,
  remove,
  resolve,
  css,
  schema,
  apply,
} as const;
