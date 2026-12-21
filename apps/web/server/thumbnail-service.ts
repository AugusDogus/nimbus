import { existsSync } from "node:fs";
import path from "node:path";
import { DriveFile } from "@nimbus/api/drive-file";
import { getConfigRoot } from "./storage-paths";
import {
  audioCoverRenderer,
  epubRenderer,
  kindleRenderer,
  officeRenderer,
  pdfRenderer,
  videoRenderer,
} from "./thumbnail-renderers";
import {
  createThumbnailer,
  imageRenderer,
  type ThumbnailRenderer,
} from "./thumbnails";

/** Linux names every open descriptor of this process under /proc, for its children too. */
const descriptorPaths = existsSync("/proc/self/fd");

/**
 * `render` reading the file through a descriptor opened without following symlinks, so a
 * symlink swapped in after the path was checked never feeds another file to a decoder. The
 * decoder processes open the descriptor's /proc path; elsewhere they open the checked path
 * itself.
 */
export const fromVerifiedFile =
  (render: ThumbnailRenderer): ThumbnailRenderer =>
  async (absolute, signal) => {
    const { handle } = await DriveFile.openFile(absolute);
    try {
      return await render(
        descriptorPaths ? `/proc/${process.pid}/fd/${handle.fd}` : absolute,
        signal,
      );
    } finally {
      await handle.close();
    }
  };

let shared: ReturnType<typeof createThumbnailer> | null = null;

/** One process-wide thumbnailer so the concurrency bound covers every request. */
export function thumbnailer() {
  if (!shared) {
    // Parallelism comes from the job limit. Images, and frames FFmpeg
    // decoded, are drawn in decoder processes with one libvips thread each,
    // so a folder of thousands of images never saturates every core; the
    // server itself loads no image library.
    // Decoders run as bounded subprocesses. Without one installed, files of
    // that kind keep their generic icon.
    const pdftoppm = Bun.which("pdftoppm");
    const ffmpeg = Bun.which("ffmpeg");
    const bsdtar = Bun.which("bsdtar");
    const limited = Bun.which("prlimit") !== null;
    const renderers: Partial<
      Record<
        "audio" | "image" | "pdf" | "video" | "office" | "epub" | "kindle",
        ThumbnailRenderer
      >
    > = {};
    if (limited) {
      renderers.image = fromVerifiedFile(imageRenderer);
      renderers.kindle = fromVerifiedFile(kindleRenderer);
    }
    if (limited && pdftoppm)
      renderers.pdf = fromVerifiedFile(pdfRenderer(pdftoppm));
    if (limited && ffmpeg) {
      renderers.video = fromVerifiedFile(videoRenderer(ffmpeg));
      renderers.audio = fromVerifiedFile(audioCoverRenderer(ffmpeg));
    }
    if (limited && bsdtar) {
      renderers.office = fromVerifiedFile(officeRenderer(bsdtar));
      renderers.epub = fromVerifiedFile(epubRenderer);
    }
    const missing = [
      !limited && "prlimit (util-linux) for every kind",
      !pdftoppm && "pdftoppm (poppler-utils) for PDFs",
      !ffmpeg && "ffmpeg for videos",
      !bsdtar && "bsdtar (libarchive-tools) for office documents and books",
    ].filter(Boolean);
    if (missing.length)
      console.warn(
        `Nimbus thumbnails: ${missing.join(", ")} not found on PATH. Those files show generic icons; previews and downloads are unaffected. The Docker image includes them.`,
      );
    shared = createThumbnailer({
      cacheDirectory: path.join(getConfigRoot(), "cache", "thumbnails"),
      renderers,
    });
  }
  return shared;
}
