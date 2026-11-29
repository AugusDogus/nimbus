import { Link } from "@/components/link";
import { AppFrame } from "@/components/app-frame";
import { PageNotice } from "@/components/page-notice";
import { Button } from "@/components/ui/button";
import { UploadProvider } from "@/components/upload-provider";
import type { SignedIn } from "@/lib/session-query";
import { DriveRoot } from "@nimbus/api/drive-root";
import { FilesShell } from "./files-shell";

/** An address that names no page, for a signed-in account: in the app, with a way back. */
export default function SignedInNotFound({ session }: { session: SignedIn }) {
  return (
    <UploadProvider>
      <AppFrame.Root>
        <FilesShell session={session}>
          <PageNotice
            title="Page not found"
            description="Nothing is at this address."
            actions={
              <Button variant="tertiary" render={<Link to="/" />}>
                Open {DriveRoot.label}
              </Button>
            }
          />
        </FilesShell>
      </AppFrame.Root>
    </UploadProvider>
  );
}
