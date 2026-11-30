import { useRef, useState } from "react";
import { lazyComponent } from "@/components/lazy-component";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { FileEntry } from "./types";
import { useHomesExposure } from "../shared/home-folders-notice";
import { SharePeople } from "../shared/share-people";
import { ShareLinks } from "../shared/share-links";

const FileRequestDialog = lazyComponent(
  () => import("../shared/file-request-dialog"),
);

/** Who has access to an item and the links to it, each as rows to change in place. */
export function SharingDialog({
  entry,
  onClose,
}: {
  entry: Pick<FileEntry, "name" | "path" | "type">;
  onClose: () => void;
}) {
  const exposure = useHomesExposure(entry.path);
  const name = entry.path ? entry.name : DriveRoot.label;
  // Someone picked but not added, or an editor with changes, holds against a stray press outside.
  const [peopleUnsaved, setPeopleUnsaved] = useState(false);
  const [linksUnsaved, setLinksUnsaved] = useState(false);
  // A mouse or keyboard starts in the add field; a finger keeps the default, the panel itself,
  // so no keyboard slides up. The field is off while sharing here is refused.
  const addField = useRef<HTMLInputElement>(null);
  const [requesting, setRequesting] = useState(false);
  return (
    <Dialog
      open
      unsavedInput={peopleUnsaved || linksUnsaved}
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
        // Clipped, not hidden: an editor scrolled into view then moves the body, never the frame.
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
          <ShareLinks
            entry={entry}
            name={name}
            exposure={exposure}
            onUnsavedChange={setLinksUnsaved}
          />
          {entry.type === "dir" && (
            <div className="py-3.5">
              <Button
                type="button"
                variant="tertiary"
                onClick={() => setRequesting(true)}
              >
                Request files
              </Button>
            </div>
          )}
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
