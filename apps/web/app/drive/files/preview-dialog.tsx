import { lazyComponent } from "@/components/lazy-component";
import { CodeLoad } from "@/lib/code-load";
import { TextPreviewLoading } from "./preview/preview-shape";
import type { FilePreviewProps } from "./preview/file-preview";
import type { PreviewDialogProps } from "./preview/preview-dialog-body";

export type { FilePreviewProps, PreviewDialogProps };

// Nothing about previews loads until one opens: the dialog, then the renderer
// for that file's kind, are separate chunks.
const dialogCode = () => import("./preview/preview-dialog-body");

export const PreviewDialog = lazyComponent<PreviewDialogProps>(dialogCode);

let preloading: Promise<unknown> | null = null;

/**
 * Starts loading the preview dialog's code before one opens, so the first opens as quickly as the
 * next: once a listing has settled, and when one of its rows is pointed at or focused. It is never
 * part of a page's first load. A failure says nothing here: opening loads again, and says so then.
 */
export function preloadPreview() {
  preloading ??= CodeLoad.load(dialogCode).catch(() => {
    preloading = null;
  });
}

export const FilePreview = lazyComponent<FilePreviewProps>(
  () => import("./preview/file-preview"),
  <TextPreviewLoading />,
);
