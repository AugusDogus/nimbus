import { Link } from "@/components/link";
import { PageNotice } from "@/components/page-notice";
import { Button } from "@/components/ui/button";
import { DriveRoot } from "@nimbus/api/drive-root";

export function FolderError({ reset }: { reset: () => void }) {
  return (
    <PageNotice
      title="Could not open this folder"
      description="The folder may have moved, your access may have changed, or the server may be unavailable. Your files have not been changed."
      actions={
        <>
          <Button onClick={reset}>Try again</Button>
          <Button variant="tertiary" render={<Link to="/" />}>
            Open {DriveRoot.label}
          </Button>
        </>
      }
    />
  );
}
