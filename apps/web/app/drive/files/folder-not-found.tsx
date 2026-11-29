import { Link } from "@/components/link";
import { PageNotice } from "@/components/page-notice";
import { Button } from "@/components/ui/button";
import { DriveRoot } from "@nimbus/api/drive-root";

export function FolderNotFound() {
  return (
    <PageNotice
      title="Folder not found"
      description="This folder may have moved or been deleted. Open your drive to find it again."
      actions={
        <Button variant="tertiary" render={<Link to="/" />}>
          Open {DriveRoot.label}
        </Button>
      }
    />
  );
}
