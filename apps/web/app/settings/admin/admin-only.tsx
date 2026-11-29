import { Link } from "@/components/link";
import { PageNotice } from "@/components/page-notice";
import { Button } from "@/components/ui/button";
import { DriveRoot } from "@nimbus/api/drive-root";

/**
 * An administration page opened by an account that is not an administrator. Only such accounts
 * see it, so its code loads only for them.
 */
export default function AdminOnly() {
  return (
    <PageNotice
      title="Administrators only"
      description="Only server administrators can open this page."
      actions={
        <Button variant="tertiary" render={<Link to="/" />}>
          Open {DriveRoot.label}
        </Button>
      }
    />
  );
}
