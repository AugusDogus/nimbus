import { useEffect, useState } from "react";
import { LinkUnlock } from "@/lib/link-unlock";
import { useHydrated } from "@/lib/use-hydrated";
import { useServerField } from "@/lib/use-server-field";
import { useLocalTime } from "@/lib/use-local-time";
import { useQuery } from "@tanstack/react-query";
import { NimbusLogo } from "@/components/nimbus-logo";
import { NimbusWordmark } from "@/components/nimbus-wordmark";
import { FileName } from "@/components/file-name";
import { Button } from "@/components/ui/button";
import { ByteSize } from "@/lib/byte-size";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field";
import { ThemeToggle } from "@/components/theme-toggle";
import { EntryThumbnail } from "@/app/drive/files/entry-thumbnail";
import {
  publicShareQuery,
  shareEndpoint,
  ShareResult,
  shareUrl,
} from "./share-result";
import { FilePreview } from "@/app/drive/files/preview-dialog";
import { lazyComponent } from "@/components/lazy-component";

/** A placeholder bar, drawn here rather than by `Skeleton` to keep this page's startup code small. */
const pulse = "animate-pulse bg-accent motion-reduce:animate-none";

/**
 * An item's icon by its type, as the app draws it without an icon theme. Its code loads apart
 * from the page's: the server draws the icons, and preloads the code with a folder's page,
 * which hydrates once it is here (`preload`), so they stay as drawn.
 */
export const NimbusIcon = lazyComponent(
  async () => ({
    default: (await import("@/app/drive/files/nimbus-icon")).NimbusIcon,
  }),
  <span aria-hidden className="size-5 shrink-0" />,
);

/** The way back to the link's top, once a visitor leaves it. */
const ShareTrail = lazyComponent(() => import("./share-trail"));

const icon = (entry: { type: string; name: string }) => (
  <NimbusIcon
    type={entry.type}
    name={entry.name}
    className="size-5 shrink-0 text-muted-foreground"
  />
);

function Expiry({ time }: { time: number }) {
  const text = useLocalTime(time, "date");
  return text ? ` · Expires ${text}` : null;
}

export function PublicShare({ token }: { token: string }) {
  const [path, setPath] = useState("");
  const [password, setPassword] = useState("");
  // What was typed or autofilled before the page's code ran.
  const passwordField = useServerField(setPassword);
  const hydrated = useHydrated();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const endpoint = shareEndpoint(token);
  const url = shareUrl(token, path);
  const share = useQuery(publicShareQuery(token, path));
  // As the server titles the page: browsers name a printout or a saved page after it.
  const title = (share.data && ShareResult.title(share.data)) ?? "Nimbus";
  useEffect(() => {
    document.title = title;
  }, [title]);
  const unavailable = share.isError
    ? share.error.message
    : share.data?.kind === "unavailable"
      ? share.data.message
      : null;
  return (
    <div className="mx-auto flex min-h-dvh max-w-5xl flex-col px-4 pb-12">
      <header className="mb-8 flex h-16 items-center justify-between border-b">
        <div className="flex items-center gap-2 font-semibold">
          <NimbusLogo className="size-8" />
          <NimbusWordmark />
        </div>
        <ThemeToggle />
      </header>
      {share.isPending ? (
        <div
          role="status"
          aria-label="Loading shared files"
          className="flex flex-1 flex-col gap-6"
        >
          <div aria-hidden className="space-y-2.5 py-1">
            <div className={`${pulse} h-6 w-56 max-w-full rounded-md`} />
            <div className={`${pulse} h-3.5 w-24 rounded-md`} />
          </div>
          <div
            aria-hidden
            className={`${pulse} min-h-[28rem] flex-1 rounded-lg`}
          />
        </div>
      ) : unavailable !== null ||
        !share.data ||
        share.data.kind === "unavailable" ? (
        <div className="space-y-3 rounded-lg border p-6">
          <h1 className="text-balance text-xl font-semibold">
            Share unavailable
          </h1>
          <p role="alert" className="text-pretty text-muted-foreground">
            {unavailable}
          </p>
        </div>
      ) : share.data.kind === "locked" ? (
        <form
          className="mx-auto max-w-sm space-y-4 rounded-lg border p-6"
          onSubmit={(event) =>
            void (async () => {
              event.preventDefault();
              setBusy(true);
              setError(null);
              try {
                const response = await fetch(endpoint, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ password }),
                });
                if (!response.ok)
                  throw new Error(
                    await LinkUnlock.failure(
                      response,
                      "Could not unlock this share. Try again.",
                    ),
                  );
                setPassword("");
                await share.refetch();
              } catch (error) {
                setError(
                  error instanceof Error
                    ? error.message
                    : "Could not unlock this share.",
                );
              } finally {
                setBusy(false);
              }
            })()
          }
        >
          <h1 className="text-balance text-xl font-semibold">
            Protected share
          </h1>
          <p className="text-pretty text-sm text-muted-foreground">
            Enter the password provided by the owner.
          </p>
          <FieldLabel htmlFor="share-password">Password</FieldLabel>
          <Input
            ref={passwordField}
            id="share-password"
            type="password"
            required
            maxLength={128}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {/* Before hydration a click would submit the form natively and reload the page. */}
          <Button loading={busy} type="submit" disabled={!hydrated || busy}>
            {/* A link with many recent attempts checks one every few seconds. */}
            Unlock
          </Button>
        </form>
      ) : (
        <main className="flex flex-1 flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-balance text-2xl font-semibold [overflow-wrap:anywhere]">
                {share.data.entry.name}
              </h1>
              <p className="text-pretty mt-1 text-sm tabular-nums text-muted-foreground">
                {share.data.entry.type === "file"
                  ? ByteSize.format(share.data.entry.size)
                  : share.data.entries.length === 1
                    ? "1 item"
                    : `${share.data.entries.length.toLocaleString()} items`}
                {share.data.mode === "view" && (
                  <>
                    {" · "}
                    <span>Preview only</span>
                  </>
                )}
                {share.data.expiresAt !== null && (
                  <Expiry time={share.data.expiresAt} />
                )}
              </p>
            </div>
            {share.data.mode === "download" && (
              <Button render={<a href={`${url}&download=1`} download />}>
                {share.data.items
                  ? "Download all"
                  : share.data.entry.type === "dir"
                    ? "Download ZIP"
                    : "Download"}
              </Button>
            )}
          </div>
          {path && <ShareTrail token={token} path={path} onOpen={setPath} />}
          {share.data.entry.type === "file" ? (
            // A file shows as tall as the window allows: it fills the rest of the page. An
            // archive's list is as tall as what it holds (`data-fits-content`), and the page
            // scrolls.
            <div className="relative min-h-[28rem] flex-1 has-data-fits-content:min-h-0 has-data-fits-content:flex-none">
              <div className="absolute inset-0 overflow-hidden has-data-fits-content:static has-data-fits-content:overflow-visible">
                <FilePreview
                  name={share.data.entry.name}
                  url={`${url}&preview=1`}
                  stage="page"
                  book={
                    share.data.book === undefined
                      ? undefined
                      : {
                          kind: "link",
                          token,
                          entry: share.data.entry,
                          facts: share.data.book,
                          download: share.data.mode === "download",
                        }
                  }
                />
              </div>
            </div>
          ) : share.data.entries.length === 0 ? (
            <p className="text-muted-foreground">
              This shared folder is empty.
            </p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {share.data.entries.map((entry) => (
                <li key={entry.path}>
                  <button
                    className="flex w-full items-center gap-3 p-4 text-left hover:bg-accent"
                    onClick={() => setPath(entry.path)}
                  >
                    {/* One box for every item, its thumbnail or its icon, so names line up. */}
                    <EntryThumbnail
                      entry={entry}
                      share={token}
                      fallback={icon(entry)}
                      className="-my-1.5 size-8 overflow-hidden rounded-sm"
                    />
                    <FileName name={entry.name} className="text-sm" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </main>
      )}
    </div>
  );
}
