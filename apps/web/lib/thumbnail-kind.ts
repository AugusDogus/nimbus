/**
 * Names the server can make thumbnails for: raster images, PDFs and videos, including video
 * browsers cannot play, whose frame stands in for a player, and office documents, which may keep
 * a picture of their first page, and EPUB, MOBI and AZW3 books, which may name a cover. Not Flash
 * movies (`.swf`): most are vector animation, with no
 * video frame for FFmpeg to decode, and compressed ones would need zlib in its build.
 * Kept apart from FileKind so the file grid does not ship the full type table.
 */
const THUMBNAIL_EXTENSIONS = new Set([
  "png",
  "apng",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "tif",
  "tiff",
  "pdf",
  "mp4",
  "m4v",
  "mov",
  "webm",
  "mkv",
  "ogv",
  "avi",
  "wmv",
  "asf",
  "flv",
  "bik",
  "docx",
  "xlsx",
  "xlsm",
  "pptx",
  "odt",
  "ods",
  "odp",
  "epub",
  "mobi",
  "azw3",
]);

/** The square thumbnails fit inside, in pixels. They are never larger than their image. */
export const THUMBNAIL_SIZE = 256;

export const hasThumbnail = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && THUMBNAIL_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
};

export const thumbnailExtensions = () => [...THUMBNAIL_EXTENSIONS];
