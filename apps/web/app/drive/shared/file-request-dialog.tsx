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
import { queryClient, trpcClient, trpc } from "@/lib/trpc";
import { PasswordDraft, PasswordFields } from "./link-password";
import { UploadLinkDraft, UploadLinkFields } from "./upload-link-settings";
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

/** Changes a saved upload link; the sharing dialog creates them. */
export default function FileRequestDialog({
  request,
  onClose,
}: {
  request: EditableFileRequest;
  onClose: () => void;
}) {
  const top = useQuery(trpc.access.me.queryOptions()).data?.top ?? "";
  const [draft, setDraft] = useState(() => UploadLinkDraft.from(request));
  const [password, setPassword] = useState(
    PasswordDraft.initial(request.passwordProtected),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await trpcClient.fileRequests.update.mutate({
        id: request.id,
        ...UploadLinkDraft.toSettings(draft, Date.now()),
        password: PasswordDraft.toUpdate(password),
      });
      await queryClient.invalidateQueries({ queryKey: ["file-requests"] });
      onClose();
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
  const unsavedInput =
    !UploadLinkDraft.same(draft, UploadLinkDraft.from(request)) ||
    !PasswordDraft.same(
      password,
      PasswordDraft.initial(request.passwordProtected),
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
            Edit request for {BreadcrumbTrail.name(request.path, top)}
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
          <UploadLinkFields
            id="file-request"
            value={draft}
            onChange={setDraft}
          />
          <PasswordFields
            id="file-request"
            passwordProtected={request.passwordProtected}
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
