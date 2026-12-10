import { useRef, useState, type ReactNode } from "react";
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
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { FileName } from "@/components/file-name";
import { Button } from "@/components/ui/button";
import { Device } from "@/lib/device";
import { useIcons } from "@/lib/icon-context";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { FileEntry } from "./types";
import { useHomesExposure } from "../shared/home-folders-notice";
import { SharePeople } from "../shared/share-people";
import { ShareLinks } from "../shared/share-links";

type InitialFocus = (type: string) => true | HTMLInputElement;

/**
 * Who has access to an item and the links to it, each as rows to change in place. In a narrow
 * window it is a sheet along the bottom edge, in reach of a thumb, that a swipe down closes.
 */
export function SharingDialog({
  entry,
  onClose,
}: {
  entry: Pick<FileEntry, "name" | "path" | "type">;
  onClose: () => void;
}) {
  const narrow = Device.useNarrow();
  const exposure = useHomesExposure(entry.path);
  const name = entry.path ? entry.name : DriveRoot.label;
  // Someone picked but not added, or an editor with changes, holds against a stray press outside.
  const [peopleUnsaved, setPeopleUnsaved] = useState(false);
  const [linksUnsaved, setLinksUnsaved] = useState(false);
  const unsaved = peopleUnsaved || linksUnsaved;
  // A mouse or keyboard starts in the add field; a finger keeps the default, the panel itself,
  // so no keyboard slides up. The field is off while sharing here is refused.
  const addField = useRef<HTMLInputElement>(null);
  const initialFocus: InitialFocus = (type) =>
    type === "touch" || !addField.current || addField.current.disabled
      ? true
      : addField.current;
  const title = (
    <>
      <span className="shrink-0 text-muted-foreground">Share</span>{" "}
      <FileName name={entry.name} />
    </>
  );
  // Relative, so the hidden form input of a checkbox, which Fluid Functionalism places absolutely
  // where the box is, scrolls with this body instead of stretching the dialog.
  const sections = (
    <div className="relative min-h-0 flex-1 divide-y overflow-y-auto overscroll-contain px-6 pb-2 max-md:px-4 [&>:first-child]:pt-1.5">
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
  );
  if (narrow)
    return (
      <SharingSheet
        name={entry.name}
        title={title}
        unsaved={unsaved}
        initialFocus={initialFocus}
        onClose={onClose}
      >
        {sections}
      </SharingSheet>
    );
  return (
    <Dialog
      open
      unsavedInput={unsaved}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        size="lg"
        initialFocus={initialFocus}
        // Clipped, not hidden: an editor scrolled into view then moves the body, never the frame.
        className="grid max-h-[min(720px,calc(100dvh-6rem))] max-w-[480px] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-clip p-0"
      >
        <DialogHeader className="mb-0 px-6 pt-5 pr-12 pb-2">
          <DialogTitle
            className="flex min-w-0 gap-[0.25em]"
            title={`Share ${entry.name}`}
          >
            {title}
          </DialogTitle>
        </DialogHeader>
        {sections}
        <div className="flex justify-end border-t px-6 py-3">
          <DialogClose
            render={<Button className="pointer-coarse:h-11">Done</Button>}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The share dialog as a bottom sheet, like the app's other sheets: dragged down by its handle or
 * from the top of its scrolled body, it closes. With changes unsaved, a press beside it does
 * nothing, as in the dialog, and a swipe asks before discarding them.
 */
function SharingSheet({
  name,
  title,
  unsaved,
  initialFocus,
  onClose,
  children,
}: {
  name: string;
  title: ReactNode;
  unsaved: boolean;
  initialFocus: InitialFocus;
  onClose: () => void;
  children: ReactNode;
}) {
  const XIcon = useIcons().x;
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  return (
    <Drawer
      open
      showSwipeHandle
      disablePointerDismissal={unsaved}
      onOpenChange={(open, details) => {
        if (open) return;
        if (unsaved && details.reason === "swipe") {
          details.cancel();
          setConfirmDiscard(true);
          return;
        }
        onClose();
      }}
    >
      <DrawerContent
        initialFocus={initialFocus}
        className="max-h-[calc(100dvh-4rem)]"
      >
        <DrawerHeader className="relative px-4 pt-3 pr-12 pb-2 text-left">
          <DrawerTitle
            className="flex min-w-0 gap-[0.25em] text-lg"
            title={`Share ${name}`}
          >
            {title}
          </DrawerTitle>
          <DrawerClose
            render={
              <Button
                variant="ghost"
                size="icon"
                className="absolute top-1 right-2"
              >
                <XIcon />
                <span className="sr-only">Close</span>
              </Button>
            }
          />
        </DrawerHeader>
        {children}
        <div className="flex shrink-0 border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <DrawerClose render={<Button className="h-11 flex-1">Done</Button>} />
        </div>
        {/* The question's own backdrop lies under the sheet's layer, so the sheet dims here. */}
        {confirmDiscard && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-10 rounded-[inherit] bg-black/40 dark:bg-black/80"
          />
        )}
        <AlertDialog
          open={confirmDiscard}
          onOpenChange={(open) => {
            if (!open) setConfirmDiscard(false);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="text-balance">
                Discard your changes?
              </AlertDialogTitle>
              <AlertDialogDescription>
                What you changed here has not been saved. Sharing of {name} is
                unchanged.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep editing</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onClose}>
                Discard
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DrawerContent>
    </Drawer>
  );
}
