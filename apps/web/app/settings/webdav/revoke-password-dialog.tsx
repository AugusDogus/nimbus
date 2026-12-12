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
import { usePasswordChange } from "./use-password-change";

export default function RevokePasswordDialog({
  password,
  onClose,
}: {
  password: { id: string; name: string };
  onClose: () => void;
}) {
  const { run, busy, stale, error } = usePasswordChange();
  const revoke = async () => {
    if (await run({ kind: "revoke", id: password.id })) onClose();
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto [&>*]:min-w-0">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-balance">
            {stale ? "App password revoked" : "Revoke app password?"}
          </AlertDialogTitle>
          <AlertDialogDescription className="break-words text-pretty">
            {password.name} {stale ? "has lost" : "will lose"} access. Your
            files will remain intact.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-pretty text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {stale ? "Close" : "Cancel"}
          </AlertDialogCancel>
          {!stale && (
            <AlertDialogAction disabled={busy} onClick={() => void revoke()}>
              {busy ? "Revoking…" : "Revoke"}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
