import { lazyComponent } from "@/components/lazy-component";
import { CodeLoad } from "@/lib/code-load";
import { TextPreviewLoading } from "./preview/preview-shape";
import type { FileEntry } from "./types";
import type { FilePreviewProps } from "./preview/file-preview";
import type { PreviewDialogProps } from "./preview/preview-dialog-body";

export type { FilePreviewProps, PreviewDialogProps };

// The dialog can load ahead of time. File-specific renderers load on open.
const dialogCode = () => import("./preview/preview-dialog-body");

export const PreviewDialog = lazyComponent<PreviewDialogProps>(dialogCode);

let preloading: ReturnType<typeof loadPreview> | undefined;

function loadPreview() {
  return CodeLoad.load(dialogCode).catch(() => {
    preloading = undefined;
    return null;
  });
}

/**
 * Starts loading the preview dialog's code before one opens, so the first opens as quickly as the
 * next: once a listing has settled, and when one of its rows is pointed at or focused. It is never
 * part of a page's first load. A failure says nothing here: opening loads again, and says so then.
 */
export function preloadPreview() {
  preloading ??= loadPreview();
}

export function prefetchPreview(entry: FileEntry, row: HTMLElement) {
  preloadPreview();
  void preloading?.then((dialog) => dialog?.prefetchPreviewDetails(entry, row));
}

export const FilePreview = lazyComponent<FilePreviewProps>(
  () => import("./preview/file-preview"),
  <TextPreviewLoading />,
);
