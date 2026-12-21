import { useEffect, useRef, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { HomesExposure } from "@nimbus/api/home-container-sharing";
import { Button } from "@/components/ui/button";
import { queryClient, trpcClient } from "@/lib/trpc";
import type { WebRouter } from "@/server/web-router";
import { HomeFoldersNotice, HomesExposureGate } from "./home-folders-notice";
import { LinkKind, LinkKindToggle } from "./link-kind";
import { PasswordDraft, PasswordFields } from "./link-password";
import { LinkSettingsDraft, LinkSettingsFields } from "./link-settings";
import { UploadLinkDraft, UploadLinkFields } from "./upload-link-settings";

type Outputs = inferRouterOutputs<WebRouter>;
/** A link whose every item the editor's user manages, the only kind they may change. */
export type ShareLink = Extract<
  Outputs["shares"]["list"][number],
  { kind: "managed" }
>;
export type UploadLink = Outputs["fileRequests"]["list"][number];

/** What the editor works on: a link it creates, or a saved one it changes in place. */
export type LinkEditing =
  | { kind: "new" }
  | { kind: "share"; link: ShareLink }
  | { kind: "upload"; link: UploadLink };

/** A link the editor made, with the address to hand out. */
export type CreatedLink = { kind: LinkKind; url: string };

const startingKind = (editing: LinkEditing): LinkKind =>
  editing.kind === "share"
    ? editing.link.mode
    : editing.kind === "upload"
      ? "upload"
      : "download";

/**
 * Creates a link to `path`, or edits a saved one, inside the sharing dialog. Reports through
 * `onUnsavedChange` whether anything differs from how it opened.
 */
export function LinkEditor({
  editing,
  path,
  name,
  folder,
  exposure,
  onCreated,
  onClose,
  onUnsavedChange,
}: {
  editing: LinkEditing;
  path: string;
  /** The item as warnings name it. */
  name: string;
  folder: boolean;
  exposure: HomesExposure | undefined;
  onCreated: (link: CreatedLink) => void;
  onClose: () => void;
  onUnsavedChange: (unsaved: boolean) => void;
}) {
  const initial = {
    kind: startingKind(editing),
    settings:
      editing.kind === "share"
        ? LinkSettingsDraft.from(editing.link)
        : LinkSettingsDraft.empty,
    upload:
      editing.kind === "upload"
        ? UploadLinkDraft.from(editing.link)
        : UploadLinkDraft.empty,
    password: PasswordDraft.initial(
      editing.kind !== "new" && editing.link.passwordProtected,
    ),
  };
  const [kind, setKind] = useState(initial.kind);
  const [settings, setSettings] = useState(initial.settings);
  const [upload, setUpload] = useState(initial.upload);
  const [password, setPassword] = useState(initial.password);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unsaved =
    kind !== initial.kind ||
    !LinkSettingsDraft.same(settings, initial.settings) ||
    !UploadLinkDraft.same(upload, initial.upload) ||
    !PasswordDraft.same(password, initial.password);
  useEffect(() => onUnsavedChange(unsaved), [unsaved, onUnsavedChange]);
  useEffect(() => () => onUnsavedChange(false), [onUnsavedChange]);
  // The editor takes the place of the button or row that opened it, so focus moves into it.
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    form.current?.scrollIntoView({ block: "nearest" });
    form.current
      ?.querySelector<HTMLElement>("button, input, [tabindex='0']")
      ?.focus({ preventScroll: true });
  }, []);
  const creating = editing.kind === "new";
  const uploading = kind === "upload";
  const homesId = uploading ? "share-upload-homes" : "share-link-homes";
  const blocked = creating && HomesExposureGate.blocked(exposure, acknowledged);
  const save = async () => {
    setBusy(true);
    setError(null);
    const now = Date.now();
    try {
      if (editing.kind === "new" && kind === "upload") {
        const { token } = await trpcClient.fileRequests.create.mutate({
          path,
          ...UploadLinkDraft.toSettings(upload, now),
          ...PasswordDraft.toCreate(password),
          ...HomesExposureGate.input(exposure, acknowledged),
        });
        await queryClient.invalidateQueries({ queryKey: ["file-requests"] });
        onCreated({ kind, url: `${window.location.origin}/r/${token}` });
      } else if (editing.kind === "new" && kind !== "upload") {
        const { token } = await trpcClient.shares.create.mutate({
          path,
          ...LinkSettingsDraft.toSettings({ ...settings, mode: kind }, now),
          ...PasswordDraft.toCreate(password),
          ...HomesExposureGate.input(exposure, acknowledged),
        });
        await queryClient.invalidateQueries({ queryKey: ["shares"] });
        onCreated({ kind, url: `${window.location.origin}/s/${token}` });
      } else if (editing.kind === "share" && kind !== "upload") {
        await trpcClient.shares.update.mutate({
          id: editing.link.id,
          ...LinkSettingsDraft.toSettings({ ...settings, mode: kind }, now),
          password: PasswordDraft.toUpdate(password),
        });
        await queryClient.invalidateQueries({ queryKey: ["shares"] });
        onClose();
      } else if (editing.kind === "upload") {
        await trpcClient.fileRequests.update.mutate({
          id: editing.link.id,
          ...UploadLinkDraft.toSettings(upload, now),
          password: PasswordDraft.toUpdate(password),
        });
        await queryClient.invalidateQueries({ queryKey: ["file-requests"] });
        onClose();
      }
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The link could not be saved. Nothing changed. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  // A saved link keeps its type, except that a public link can switch between view and download.
  const kinds: readonly LinkKind[] =
    editing.kind === "new"
      ? folder
        ? ["view", "download", "upload"]
        : ["view", "download"]
      : editing.kind === "share"
        ? ["view", "download"]
        : [];
  return (
    <form
      ref={form}
      aria-label={
        creating ? "New link" : `Edit ${LinkKind.label(initial.kind)} link`
      }
      className="my-1 grid grid-cols-[minmax(0,1fr)] gap-3 rounded-xl border bg-card p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {kinds.length > 0 && (
        <LinkKindToggle options={kinds} value={kind} onChange={setKind} />
      )}
      {uploading ? (
        <UploadLinkFields
          id="share-upload"
          value={upload}
          onChange={setUpload}
        />
      ) : (
        <LinkSettingsFields
          id="share-link"
          value={settings}
          onChange={setSettings}
        />
      )}
      <PasswordFields
        id="share-link"
        passwordProtected={initial.password.kind === "keep"}
        value={password}
        onChange={setPassword}
      />
      {creating && (
        <HomeFoldersNotice
          id={homesId}
          name={name}
          sharing={uploading ? "uploadLink" : "link"}
          exposure={exposure}
          acknowledged={acknowledged}
          onAcknowledgedChange={setAcknowledged}
        />
      )}
      {error && (
        <p role="alert" className="text-pretty text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <span className="flex-1 text-xs text-muted-foreground">
          {creating ? "" : "Same address"}
        </span>
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={onClose}
          className="pointer-coarse:h-11"
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={busy || blocked}
          aria-describedby={
            creating && exposure?.kind !== "none" ? homesId : undefined
          }
          className="pointer-coarse:h-11"
        >
          {creating ? "Create and copy" : "Save"}
        </Button>
      </div>
    </form>
  );
}
