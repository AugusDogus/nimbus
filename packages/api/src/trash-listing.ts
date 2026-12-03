import { lstat } from "node:fs/promises";
import path from "node:path";
import { getDataRoot } from "./data-root";
import type { DriveStore, TrashItem } from "./drive-store";

/** A trash item as Trash lists it, with whether it is a folder, so its row draws its icon. */
export type ListedTrashItem = TrashItem & { type: "dir" | "file" };

/** Trash items looked at on disk at once. */
const concurrency = 32;

/**
 * The trash items `userId` deleted, or everyone's for `null`, each with its type as it lies in
 * the trash folder. An item missing there, whose restore would say so, lists as a file.
 */
async function list(
  store: DriveStore,
  userId: string | null,
): Promise<ListedTrashItem[]> {
  const items = await store.listTrash(userId);
  const directory = path.join(getDataRoot(), ".nimbus", "trash");
  const typed = async (item: TrashItem): Promise<ListedTrashItem> => {
    try {
      const stats = await lstat(path.join(directory, item.id));
      return { ...item, type: stats.isDirectory() ? "dir" : "file" };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return { ...item, type: "file" };
      throw error;
    }
  };
  const listed: ListedTrashItem[] = [];
  for (let start = 0; start < items.length; start += concurrency)
    listed.push(
      ...(await Promise.all(
        items.slice(start, start + concurrency).map(typed),
      )),
    );
  return listed;
}

export const TrashListing = { list } as const;
