import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ShareMode } from "@nimbus/api/drive-store";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LinkReach } from "@/lib/link-reach";
import { trpcClient, trpc } from "@/lib/trpc";
import { LinkSettingsDraft, LinkSettingsFields } from "./link-settings";
import { LinkKindToggle } from "./link-kind";
import { PasswordDraft, PasswordFields } from "./link-password";
import { BreadcrumbTrail } from "../files/breadcrumb-trail";
import { refreshPublicLinks } from "./refresh-public-links";

export type EditableLink = {
  id: string;
  targets: readonly [string, ...string[]];
  expiresAt: number | null;
  maxDownloads: number | null;
  mode: ShareMode;
  passwordProtected: boolean;
};

export default function EditLinkDialog({
  link,
  onClose,
}: {
  link: EditableLink;
  onClose: () => void;
}) {
  const top = useQuery(trpc.access.me.queryOptions()).data?.top ?? "";
  const [settings, setSettings] = useState(LinkSettingsDraft.from(link));
  const [password, setPassword] = useState(
    PasswordDraft.initial(link.passwordProtected),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await trpcClient.shares.update.mutate({
        id: link.id,
        ...LinkSettingsDraft.toSettings(settings, Date.now()),
        password: PasswordDraft.toUpdate(password),
      });
      await refreshPublicLinks();
      onClose();
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The link settings could not be saved. Your previous settings still apply. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  const unsavedInput =
    !LinkSettingsDraft.same(settings, LinkSettingsDraft.from(link)) ||
    !PasswordDraft.same(
      password,
      PasswordDraft.initial(link.passwordProtected),
    );
  return (
    <Dialog
      open
      unsavedInput={unsavedInput}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="min-w-0 break-words pr-6 text-balance">
            Edit link to{" "}
            {LinkReach.named(
              BreadcrumbTrail.name(link.targets[0], top),
              link.targets.length - 1,
            )}
          </DialogTitle>
          <DialogDescription>Keeps the same address.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <LinkKindToggle
            options={["view", "download"]}
            value={settings.mode}
            onChange={(mode) => setSettings({ ...settings, mode })}
          />
          <LinkSettingsFields
            id="edit-link"
            value={settings}
            onChange={setSettings}
          />
          <PasswordFields
            id="edit-link"
            passwordProtected={link.passwordProtected}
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
              Save changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
