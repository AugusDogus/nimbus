import { useState } from "react";
import { FileName } from "@/components/file-name";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { queryClient, trpcClient } from "@/lib/trpc";
import { toast } from "@/lib/toast";
import type { FileEntry } from "../files/types";
import { LinkKindToggle } from "./link-kind";
import { PasswordDraft, PasswordFields } from "./link-password";
import { LinkSettingsDraft, LinkSettingsFields } from "./link-settings";

/** Why an item cannot go into a link, or null when it can. */
const refusal = (entry: Pick<FileEntry, "permission">) =>
  entry.permission === "admin"
    ? null
    : "You can open it but do not manage its sharing.";

/** Create the link with expiry counted from now, returning its token. */
async function createLink(
  paths: [string, ...string[]],
  settings: LinkSettingsDraft,
  password: PasswordDraft,
) {
  const { token } = await trpcClient.shares.createForItems.mutate({
    paths,
    ...LinkSettingsDraft.toSettings(settings, Date.now()),
    ...PasswordDraft.toCreate(password),
  });
  return token;
}

const count = (items: number) =>
  `${items.toLocaleString()} ${items === 1 ? "item" : "items"}`;

/**
 * Creates one public link to several selected items, files and folders alike, with the settings
 * a link to one item takes. It makes links only: people are added one item at a time. Items this
 * account cannot share are named with why, and left out.
 */
export default function ShareItemsDialog({
  entries,
  onClose,
}: {
  entries: readonly FileEntry[];
  onClose: () => void;
}) {
  const shareable = entries.filter((entry) => refusal(entry) === null);
  const refused = entries.flatMap((entry) => {
    const reason = refusal(entry);
    return reason === null ? [] : [{ entry, reason }];
  });
  const [settings, setSettings] = useState<LinkSettingsDraft>(
    LinkSettingsDraft.empty,
  );
  const [password, setPassword] = useState(PasswordDraft.initial(false));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unsaved =
    !LinkSettingsDraft.same(settings, LinkSettingsDraft.empty) ||
    !PasswordDraft.same(password, PasswordDraft.initial(false));
  const create = async () => {
    const [first, ...rest] = shareable.map((entry) => entry.path);
    if (first === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const token = await createLink([first, ...rest], settings, password);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["shares"] }),
        queryClient.invalidateQueries({ queryKey: ["details", "sharing"] }),
      ]);
      const url = `${window.location.origin}/s/${token}`;
      await navigator.clipboard.writeText(url).then(
        () => toast.success("Link created and copied"),
        () =>
          toast.success(
            "Link created. Copy it from Shared, Public links, or an item's sharing.",
          ),
      );
      onClose();
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The link could not be created. Nothing was shared. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      unsavedInput={unsaved}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-balance">
            Share {count(entries.length)}
          </DialogTitle>
          <DialogDescription className="text-pretty">
            Creates one public link that opens{" "}
            {shareable.length === entries.length ? "all of them" : "the rest"}.
            To share with people, share each item on its own.
          </DialogDescription>
        </DialogHeader>
        {refused.length > 0 && (
          <div
            role="note"
            aria-label="Items left out"
            className="rounded-lg border bg-muted/50 p-3 text-sm"
          >
            <p className="text-pretty font-medium">
              {shareable.length === 0
                ? "You cannot share any of these items."
                : `${count(refused.length)} cannot be shared and will be left out:`}
            </p>
            <ul className="mt-2 grid gap-1.5">
              {refused.map(({ entry, reason }) => (
                <li key={entry.path} className="grid min-w-0">
                  <FileName name={entry.name} className="font-medium" />
                  <span className="text-pretty text-xs text-muted-foreground">
                    {reason}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {shareable.length > 0 ? (
          <form
            aria-label="New link"
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <LinkKindToggle
              options={["view", "download"]}
              value={settings.mode}
              onChange={(mode) => setSettings({ ...settings, mode })}
            />
            <LinkSettingsFields
              id="share-items"
              value={settings}
              onChange={setSettings}
            />
            <PasswordFields
              id="share-items"
              passwordProtected={false}
              value={password}
              onChange={setPassword}
            />
            {error && (
              <p role="alert" className="text-pretty text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="tertiary"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {refused.length > 0
                  ? `Share ${count(shareable.length)}`
                  : "Create and copy"}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <DialogFooter>
            <Button type="button" onClick={onClose}>
              Close
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
