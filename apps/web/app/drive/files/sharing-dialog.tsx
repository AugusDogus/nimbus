import { useEffect, useId, useRef, useState } from "react";
import { lazyComponent } from "@/components/lazy-component";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field";
import { queryClient, trpcClient } from "@/lib/trpc";
import { toast } from "@/lib/toast";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { FileEntry } from "./types";
import { LinkSettingsDraft, LinkSettingsFields } from "../shared/link-settings";
import { LinkKindToggle } from "../shared/link-kind";
import {
  HomeFoldersNotice,
  HomesExposureGate,
  useHomesExposure,
} from "../shared/home-folders-notice";
import { SharePeople } from "../shared/share-people";
import { ShareSection } from "../shared/share-section";

const FileRequestDialog = lazyComponent(
  () => import("../shared/file-request-dialog"),
);

/** Who has access to an item and the links to it. */
export function SharingDialog({
  entry,
  onClose,
}: {
  entry: Pick<FileEntry, "name" | "path" | "type">;
  onClose: () => void;
}) {
  const exposure = useHomesExposure(entry.path);
  const name = entry.path ? entry.name : DriveRoot.label;
  const [peopleUnsaved, setPeopleUnsaved] = useState(false);
  const [password, setPassword] = useState("");
  const [settings, setSettings] = useState<LinkSettingsDraft>(
    LinkSettingsDraft.empty,
  );
  const [link, setLink] = useState("");
  const linkForm = useId();
  // A new link shows where its settings are, which on a phone can be scrolled out of view.
  const linkField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (link) linkField.current?.scrollIntoView({ block: "nearest" });
  }, [link]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [linkAcknowledged, setLinkAcknowledged] = useState(false);
  // A mouse or keyboard starts in the add field; a finger keeps the default, the panel itself,
  // so no keyboard slides up. The field is off while sharing here is refused.
  const addField = useRef<HTMLInputElement>(null);
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Sharing could not be updated. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  // Someone picked but not added, or anything typed in the link form, holds against a stray
  // press outside.
  const unsavedInput =
    peopleUnsaved ||
    password !== "" ||
    !LinkSettingsDraft.same(settings, LinkSettingsDraft.empty);
  return (
    <Dialog
      open
      unsavedInput={unsavedInput}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        size="lg"
        initialFocus={(type) =>
          type === "touch" || !addField.current || addField.current.disabled
            ? true
            : addField.current
        }
        // Clipped, not hidden: content scrolled into view then moves the body, never the frame.
        className="grid max-h-[min(720px,calc(100dvh-6rem))] max-w-[480px] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-clip p-0"
      >
        <DialogHeader className="mb-0 px-6 pt-5 pr-12">
          <DialogTitle className="truncate" title={`Share ${entry.name}`}>
            <span className="text-muted-foreground">Share</span> {entry.name}
          </DialogTitle>
        </DialogHeader>
        {/* Relative, so the hidden form input of a checkbox, which Fluid Functionalism places
            absolutely where the box is, scrolls with this body instead of stretching the dialog. */}
        <div className="relative min-h-0 divide-y overflow-y-auto overscroll-contain px-6 pb-2">
          <SharePeople
            path={entry.path}
            name={name}
            exposure={exposure}
            inputRef={addField}
            onUnsavedChange={setPeopleUnsaved}
          />
          <ShareSection
            title="Links"
            tip="Anyone with a link can open it, no account needed."
          >
            <form
              id={linkForm}
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  const result = await trpcClient.shares.create.mutate({
                    path: entry.path,
                    ...LinkSettingsDraft.toSettings(settings, Date.now()),
                    ...(password ? { password } : {}),
                    ...HomesExposureGate.input(exposure, linkAcknowledged),
                  });
                  setLinkAcknowledged(false);
                  setLink(`${window.location.origin}/s/${result.token}`);
                  await queryClient.invalidateQueries({ queryKey: ["shares"] });
                });
              }}
            >
              <FieldLabel htmlFor="share-password">
                Password (optional)
              </FieldLabel>
              <Input
                id="share-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <LinkKindToggle
                options={["view", "download"]}
                value={settings.mode}
                onChange={(mode) => setSettings({ ...settings, mode })}
              />
              <LinkSettingsFields
                id="share"
                value={settings}
                onChange={setSettings}
              />
              <HomeFoldersNotice
                id="share-link-homes"
                name={name}
                sharing="link"
                exposure={exposure}
                acknowledged={linkAcknowledged}
                onAcknowledgedChange={setLinkAcknowledged}
              />
              <Button
                type="submit"
                aria-describedby={
                  exposure?.kind === "none" ? undefined : "share-link-homes"
                }
                disabled={
                  busy || HomesExposureGate.blocked(exposure, linkAcknowledged)
                }
              >
                Create link
              </Button>
              {link && (
                <div className="flex gap-2">
                  <Input
                    ref={linkField}
                    aria-label="Share link"
                    value={link}
                    readOnly
                    onFocus={(event) => event.target.select()}
                  />
                  <Button
                    type="button"
                    variant="tertiary"
                    onClick={() =>
                      void perform(async () => {
                        await navigator.clipboard.writeText(link);
                        toast.success("Link copied");
                      })
                    }
                  >
                    Copy
                  </Button>
                </div>
              )}
            </form>
            {entry.type === "dir" && (
              <Button
                type="button"
                variant="tertiary"
                className="mt-3"
                onClick={() => setRequesting(true)}
              >
                Request files
              </Button>
            )}
            {error && (
              <p
                role="alert"
                className="pt-2 text-pretty text-sm text-destructive"
              >
                {error}
              </p>
            )}
          </ShareSection>
        </div>
        <div className="flex justify-end border-t px-6 py-3">
          <DialogClose
            render={<Button className="pointer-coarse:h-11">Done</Button>}
          />
        </div>
        {/* Nested inside the content so it is a child layer of this dialog. */}
        {requesting && (
          <FileRequestDialog
            mode={{ kind: "create", folder: entry }}
            onClose={() => setRequesting(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
