/** A folder a crawl or pass could not read, relative to the root, and the error code why. */
export type UnreadableFolder = { path: string; code: string | null };

export type ReconcileReport = {
  folders: number;
  /** Folders listed in full; the others were unchanged, so only their files were stated. */
  listed: number;
  /** Folders that could not be read, so their previous contents were kept. */
  unreadable: number;
  /** Which folders could not be listed at all. */
  unreadableFolders: UnreadableFolder[];
  /** The longest time one folder held the index, a bound on the pause it caused. */
  longestSliceMs: number;
};
