import { Link } from "@/components/link";
import { PageNotice } from "@/components/page-notice";
import { Button } from "@/components/ui/button";
import { NavPlace } from "./nav-place";

/** A folder the account may not open. Says nothing about whether it exists. */
export function FolderForbidden() {
  return (
    <PageNotice
      title="You do not have access to this folder"
      description={`Ask a server administrator, or the person who shared it with you, for access. Folders shared with you are listed in ${NavPlace.labels.shared}.`}
      actions={
        <Button variant="tertiary" render={<Link to="/shared" />}>
          Open {NavPlace.labels.shared}
        </Button>
      }
    />
  );
}
