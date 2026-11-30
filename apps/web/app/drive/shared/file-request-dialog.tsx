import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field";
import { queryClient, trpcClient, trpc } from "@/lib/trpc";
import { PasswordDraft, PasswordFields } from "./link-password";
import { UploadLinkDraft, UploadLinkFields } from "./upload-link-settings";
import {
  HomeFoldersNotice,
  HomesExposureGate,
  useHomesExposure,
} from "./home-folders-notice";
import { BreadcrumbTrail } from "../files/breadcrumb-trail";

export type EditableFileRequest = {
  id: string;
  path: string;
  expiresAt: number | null;
  note: string | null;
  maxFileBytes: number | null;
  maxFiles: number | null;
  maxTotalBytes: number | null;
  passwordProtected: boolean;
};

export type FileRequestDialogMode =
  | { kind: "create"; folder: { name: string; path: string } }
  | { kind: "edit"; request: EditableFileRequest };

const draftFor = (mode: FileRequestDialogMode) =>
  mode.kind === "create"
    ? UploadLinkDraft.empty
    : UploadLinkDraft.from(mode.request);

export default function FileRequestDialog({
  mode,
  onClose,
}: {
  mode: FileRequestDialogMode;
  onClose: () => void;
}) {
  const protectedRequest =
    mode.kind === "edit" && mode.request.passwordProtected;
  const top = useQuery(trpc.access.me.queryOptions()).data?.top ?? "";
  const [draft, setDraft] = useState(() => draftFor(mode));
  const [password, setPassword] = useState(
    PasswordDraft.initial(protectedRequest),
  );
  const [link, setLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const folderPath =
    mode.kind === "create" ? mode.folder.path : mode.request.path;
  const exposure = useHomesExposure(folderPath);
  const [acknowledged, setAcknowledged] = useState(false);
  // Editing keeps an existing request's folder, so only creating one is gated.
  const gated = mode.kind === "create" ? exposure : undefined;
  const blocked =
    mode.kind === "create" && HomesExposureGate.blocked(exposure, acknowledged);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (mode.kind === "create") {
        const result = await trpcClient.fileRequests.create.mutate({
          path: mode.folder.path,
          ...UploadLinkDraft.toSettings(draft, Date.now()),
          ...PasswordDraft.toCreate(password),
          ...HomesExposureGate.input(gated, acknowledged),
        });
        setLink(`${window.location.origin}/r/${result.token}`);
      } else {
        await trpcClient.fileRequests.update.mutate({
          id: mode.request.id,
          ...UploadLinkDraft.toSettings(draft, Date.now()),
          password: PasswordDraft.toUpdate(password),
        });
        onClose();
      }
      await queryClient.invalidateQueries({ queryKey: ["file-requests"] });
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The file request could not be saved. Nothing changed. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  const name =
    mode.kind === "create"
      ? BreadcrumbTrail.name(mode.folder.path, top)
      : BreadcrumbTrail.name(mode.request.path, top);
  const unsavedInput =
    !UploadLinkDraft.same(draft, draftFor(mode)) ||
    !PasswordDraft.same(password, PasswordDraft.initial(protectedRequest));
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
            {mode.kind === "create" ? "Request files for" : "Edit request for"}{" "}
            {name}
          </DialogTitle>
          <DialogDescription className="text-pretty">
            Anyone with the link can upload into this folder. They cannot see,
            open, replace, or delete its files.
          </DialogDescription>
        </DialogHeader>
        {link ? (
          <div className="space-y-3">
            <FieldLabel htmlFor="file-request-link">Upload link</FieldLabel>
            <div className="flex gap-2">
              <Input
                id="file-request-link"
                value={link}
                readOnly
                onFocus={(event) => event.target.select()}
              />
              <Button
                type="button"
                variant="tertiary"
                onClick={() => {
                  navigator.clipboard
                    .writeText(link)
                    .catch(() =>
                      setError(
                        "Copy failed. Select the link and copy it manually.",
                      ),
                    );
                }}
              >
                Copy
              </Button>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" onClick={onClose}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <UploadLinkFields
              id="file-request"
              value={draft}
              onChange={setDraft}
            />
            <PasswordFields
              id="file-request"
              passwordProtected={protectedRequest}
              value={password}
              onChange={setPassword}
            />
            {mode.kind === "create" && (
              <HomeFoldersNotice
                id="file-request-homes"
                name={name}
                sharing="uploadLink"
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
            <DialogFooter>
              <Button
                type="button"
                variant="tertiary"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={busy || blocked}
                aria-describedby={
                  gated === undefined || gated.kind === "none"
                    ? undefined
                    : "file-request-homes"
                }
              >
                {mode.kind === "create" ? "Create upload link" : "Save changes"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
