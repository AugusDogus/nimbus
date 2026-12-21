const MiB = 1024 * 1024;

/**
 * How much the reader decodes from one book, the same for every format. Books are hostile, and
 * a small file can claim to hold far more than it does, so a book is refused once one resource
 * decodes past `resourceBytes` (an EPUB entry, or a Kindle font), one Kindle text record past
 * `recordBytes` (real ones hold 4096), or what it holds decoded past `totalBytes(size)`: four
 * times the file, and never less than 256 MB. A Kindle book is read whole and at most 64 MB, so
 * it always has 256 MB; an EPUB counts each entry once, however often its page is shown again.
 * A MOBI 6 book's text, which the reader holds whole and copies while opening it, stops at
 * `textBytes`, far past a real book's few megabytes, so a phone's tab stays within its memory.
 */
export const BookBudget = {
  resourceBytes: 64 * MiB,
  textBytes: 32 * MiB,
  recordBytes: 64 * 1024,
  totalBytes: (size: number) => Math.max(256 * MiB, 4 * size),
} as const;
