import { useRef, useState } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { FileEntry } from "./types";
import { useHomesExposure } from "../shared/home-folders-notice";
import { SharePeople } from "../shared/share-people";
import { ShareLinks } from "../shared/share-links";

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
        className={cn(
          "grid max-h-[min(720px,calc(100dvh-6rem))] max-w-[480px] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-clip p-0",
          // Clipped, not hidden: an editor scrolled into view then moves the body, never the frame.
          // In a narrow window the dialog is a sheet along the bottom edge, in reach of a thumb.
          // The motion spring keeps its centering translate, so `translate` moves the sheet back
          // down by the same half of its height: the two add up to nothing.
          "max-md:top-auto max-md:bottom-0 max-md:max-h-[calc(100dvh-4rem)] max-md:w-full max-md:max-w-none max-md:translate-y-1/2 max-md:rounded-b-none max-md:pb-[env(safe-area-inset-bottom)]",
        )}
      >
        <DialogHeader className="mb-0 px-6 pt-5 pr-12 pb-2 max-md:px-4 max-md:pr-12">
          <DialogTitle className="truncate" title={`Share ${entry.name}`}>
            <span className="text-muted-foreground">Share</span> {entry.name}
          </DialogTitle>
        </DialogHeader>
        {/* Relative, so the hidden form input of a checkbox, which Fluid Functionalism places
            absolutely where the box is, scrolls with this body instead of stretching the dialog. */}
        <div className="relative min-h-0 divide-y overflow-y-auto overscroll-contain px-6 pb-2 max-md:px-4 [&>:first-child]:pt-1.5">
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
        </div>
        <div className="flex justify-end border-t px-6 py-3 max-md:px-4">
          <DialogClose
            render={
              <Button className="pointer-coarse:h-11 max-md:flex-1">
                Done
              </Button>
            }
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
