import { TRPCError } from "@trpc/server";
import { rm } from "node:fs/promises";
import path from "node:path";
import { getAccess, type Access } from "./access";
import { auditUser, recordAudit } from "./audit";
import { getDataRoot } from "./data-root";
import type { DriveStore, TrashItem } from "./drive-store";
import { mutateFiles } from "./file-mutations";
import { FileVersions } from "./file-versions";
import { PendingChanges } from "./pending-changes";

/** Trash items deleted at once. */
const concurrency = 16;

/**
 * Permanently delete the trash items in `ids` that the caller can manage: their own items, or all
 * items for server administrators. `ids` are the items the caller was shown and confirmed, so an
 * item trashed since is kept; ids already gone or not the caller's are ignored. Holds the whole
 * trash, so a concurrent trash, restore or purge cannot race it.
 */
export async function emptyTrash(
  store: DriveStore,
  access: Access,
  ids: readonly string[],
) {
  return mutateFiles(
    [],
    { userId: access.user.id },
    async () => {
      const current = await getAccess(store, access.user.id);
      const confirmed = new Set(ids);
      const items = (
        await store.listTrash(current.isAdmin ? null : current.user.id)
      ).filter((item) => confirmed.has(item.id));
      const trashDirectory = path.join(getDataRoot(), ".nimbus", "trash");
      const purge = async (item: TrashItem) => {
        await FileVersions.discard(
          store.versions,
          getDataRoot(),
          FileVersions.trashLocation(item.id),
        );
        await rm(path.join(trashDirectory, item.id), {
          recursive: true,
          force: true,
        });
        await store.removeTrash(item.id);
        await PendingChanges.forgetTrashItem(store, item.id);
        recordAudit({
          action: "trash.purged",
          actor: auditUser(current.user),
          target: { type: "path", id: item.path },
          details: { trashId: item.id, emptied: true },
        });
      };
      // Several at once, so their database writes share commits; the first failure stops the
      // rest from starting, and those already started finish.
      let deleted = 0;
      let next = 0;
      const failures: { item: TrashItem; error: unknown }[] = [];
      const deleteNext = async () => {
        for (
          let item = items[next++];
          item && !failures.length;
          item = items[next++]
        )
          try {
            await purge(item);
            deleted++;
          } catch (error) {
            failures.push({ item, error });
          }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, items.length) }, deleteNext),
      );
      const [failure] = failures;
      if (failure)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Emptied ${deleted} of ${items.length} trash items, then could not delete "${failure.item.path}". The remaining items are still in trash. Try again, and check the server log if it keeps failing.`,
          cause: failure.error,
        });
      recordAudit({
        action: "trash.emptied",
        actor: auditUser(current.user),
        details: { deleted, everyone: current.isAdmin },
      });
      return { deleted };
    },
    // The whole trash: nothing is trashed, restored or purged while it empties.
    { trash: "all" },
  );
}
