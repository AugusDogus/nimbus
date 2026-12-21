const MiB = 1024 * 1024;

/**
 * How much the reader decodes from one book, the same for every format. Books are hostile, and
 * a small file can claim to hold far more than it does, so a book is refused once one resource
 * decodes past `resourceBytes` (an EPUB entry, or a Kindle font), one Kindle text record past
 * `recordBytes` (real ones hold 4096), or everything it decodes while open past
 * `totalBytes(size)`: four times the file, and never less than 256 MB. A Kindle book is read
 * whole and at most 64 MB, so it always has 256 MB; an EPUB's pages are extracted again when
 * they are shown again, so a large one reads to the end several times over.
 */
export const BookBudget = {
  resourceBytes: 64 * MiB,
  recordBytes: 64 * 1024,
  totalBytes: (size: number) => Math.max(256 * MiB, 4 * size),
} as const;
