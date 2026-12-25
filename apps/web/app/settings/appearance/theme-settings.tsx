import { useRouteContext } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ColorScheme, useColorScheme } from "@/lib/color-scheme";
import { Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/alert-dialog";
import { CustomThemeStyles } from "@/components/custom-theme-styles";
import { useThemePreferences } from "@/lib/theme-store";
import { ThemeOutbox } from "@/lib/theme-outbox";
import { ThemePreferences, type ThemeChange } from "@/lib/theme-preferences";
import { VsCodeTheme, type ThemeResult } from "@/lib/vscode-theme";
import { ThemeSearch } from "./theme-search";
import { AppearanceModes, ThemeLibrary } from "./theme-library";
import { lazyComponent } from "@/components/lazy-component";
import { CodeLoad } from "@/lib/code-load";
import { Skeleton } from "@/components/ui/skeleton";

// File icons load after the page: Appearance opens on colors, and its first load stays small.
const IconThemeSettings = lazyComponent(
  async () => ({
    default: (await import("./icon-theme-settings")).IconThemeSettings,
  }),
  <Skeleton className="h-56 rounded-xl motion-reduce:animate-none" />,
);
// So do the lists' grouping, below them.
const ListSettings = lazyComponent(
  async () => ({
    default: (await import("./list-settings")).ListSettings,
  }),
  <Skeleton className="h-36 rounded-xl motion-reduce:animate-none" />,
);

/**
 * Saving to the server loads just after the page, so the page opens with less code. The page
 * starts the load when it mounts, so by the first click the change applies at once.
 */
const loadSync = () => CodeLoad.load(() => import("@/lib/color-theme-sync"));

async function saveChange(
  update: ThemeChange,
  userId: string,
): Promise<ThemeResult<ThemePreferences>> {
  // Applied and queued before anything is awaited: see ThemeOutbox.
  const staged = ThemeOutbox.stage(update, userId);
  if (!staged.ok) return staged;
  try {
    const { ColorThemeSync } = await loadSync();
    return await ColorThemeSync.send(staged.value);
  } catch {
    return {
      ok: false,
      error:
        "Nimbus could not load the code that saves themes to your account. The change applies in this browser and is saved the next time Nimbus loads.",
    };
  }
}

type Confirmation = { type: "remove"; theme: VsCodeTheme } | { type: "reset" };

export function ThemeSettings() {
  useEffect(() => {
    loadSync().catch(() => {
      // The first change tries again and reports the failure where it happens.
    });
  }, []);
  const userId = useRouteContext({
    from: "/_authed",
    select: (context) => context.session.user.id,
  });
  const change = (update: ThemeChange) => saveChange(update, userId);
  const { scheme: mode, setScheme } = useColorScheme();
  const snapshot = useThemePreferences();
  const input = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const preferences =
    snapshot.status === "ready" ? snapshot.value : ThemePreferences.empty;
  const disabled = snapshot.status !== "ready" || reading;

  async function choose(appearance: "light" | "dark", id: string | null) {
    setError(null);
    const result = await change({
      kind: "select",
      appearance,
      id,
    });
    if (!result.ok) setError(result.error);
  }

  /** Saves themes to the account, selecting one variant per appearance so System can use both. */
  async function install(
    themes: VsCodeTheme[],
  ): Promise<ThemeResult<ThemePreferences>> {
    const result = await change({ kind: "install", themes });
    if (result.ok) setError(null);
    return result;
  }

  async function importFiles(files: File[]) {
    if (files.length === 0) return;
    setReading(true);
    setError(null);
    try {
      if (files.length > 40) {
        setError("Import up to 40 theme files at a time.");
        return;
      }
      const themes: VsCodeTheme[] = [];
      for (const file of files) {
        if (file.size > VsCodeTheme.maxBytes) {
          setError(
            `${file.name} is larger than 1 MB. Choose a smaller theme file.`,
          );
          return;
        }
        const result = VsCodeTheme.parse(await file.text(), file.name);
        if (!result.ok) {
          setError(`${file.name}: ${result.error}`);
          return;
        }
        themes.push(result.value);
      }
      const result = await install(themes);
      if (!result.ok) setError(result.error);
      else setAdding(false);
    } catch {
      setError(
        "The theme file could not be read. Select the file again. Your saved themes are unchanged.",
      );
    } finally {
      setReading(false);
    }
  }

  async function confirm() {
    const result =
      confirmation?.type === "reset"
        ? await change({ kind: "reset" })
        : confirmation?.type === "remove"
          ? await change({
              kind: "remove",
              id: confirmation.theme.id,
            })
          : null;
    if (result && !result.ok) setError(result.error);
    else {
      setError(null);
      setConfirmation(null);
    }
  }

  return (
    <section aria-labelledby="appearance-heading" className="space-y-6">
      {/* Applies choices at once; the app-wide copy may still be loading. */}
      <CustomThemeStyles />
      <h1
        id="appearance-heading"
        className="text-balance text-2xl font-semibold"
      >
        Appearance
      </h1>
      <AppearanceModes
        mode={mode}
        preferences={preferences}
        onChange={(next) => setScheme(ColorScheme.parse(next))}
        disabled={disabled}
      />
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-balance text-sm font-medium text-muted-foreground">
            Themes
          </h3>
          <Button
            variant="tertiary"
            size="compact"
            disabled={disabled}
            onClick={() => {
              setError(null);
              setAdding(true);
            }}
            leadingIcon={Plus}
          >
            Add theme
          </Button>
        </div>
        <ThemeLibrary
          preferences={preferences}
          onChoose={(appearance, id) => void choose(appearance, id)}
          onRemove={(theme) => {
            setError(null);
            setConfirmation({ type: "remove", theme });
          }}
          disabled={disabled}
        />
        <p className="text-pretty text-xs text-muted-foreground">
          Choose a light and dark palette independently. System follows your
          device.
        </p>
      </div>
      <IconThemeSettings />
      <ListSettings />
      <input
        ref={input}
        type="file"
        accept=".json,.jsonc,application/json"
        multiple
        className="hidden"
        aria-label="Import VS Code theme files"
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          void importFiles(files);
        }}
      />
      {((error && !adding) || snapshot.status === "error") && (
        <div className="space-y-2">
          <p role="alert" className="text-pretty text-sm text-destructive">
            {error ?? (snapshot.status === "error" ? snapshot.error : null)}
          </p>
          {snapshot.status === "error" && (
            <Button
              variant="tertiary"
              onClick={() => {
                setError(null);
                setConfirmation({ type: "reset" });
              }}
            >
              Reset saved themes
            </Button>
          )}
        </div>
      )}
      <Dialog
        open={adding}
        onOpenChange={(open) => {
          if (!reading) setAdding(open);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Add theme</DialogTitle>
            <DialogDescription>
              Import a VS Code theme or find one on Open VSX. Themes are saved
              to your account and follow you to every device.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed p-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">Theme files</p>
              <p className="text-xs text-muted-foreground">
                VS Code JSON or JSONC, up to 1 MB each.
              </p>
            </div>
            <Button
              loading={reading}
              variant="tertiary"
              size="compact"
              disabled={disabled}
              onClick={() => input.current?.click()}
              leadingIcon={Upload}
            >
              Import VS Code theme
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-pretty text-sm text-destructive">
              {error}
            </p>
          )}
          <ThemeSearch
            onInstall={async (themes) => {
              const result = await install(themes);
              if (result.ok) setAdding(false);
              return result;
            }}
            disabled={disabled}
          />
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-balance">
              {confirmation?.type === "remove"
                ? `Remove ${confirmation.theme.name}?`
                : "Reset saved themes?"}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-pretty">
              {confirmation?.type === "remove"
                ? "Nimbus will use its default palette instead. You can import this theme again later. Your files are unchanged."
                : "This removes all imported themes from your account and restores Nimbus’s default palettes. Your files are unchanged."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-pretty text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                void confirm();
              }}
            >
              {confirmation?.type === "remove"
                ? "Remove theme"
                : "Reset themes"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
