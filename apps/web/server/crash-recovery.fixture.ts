/**
 * Child process for crash-recovery.test.ts: runs one file operation against the database and
 * data root the test prepared, and kills itself with SIGKILL between the operation's
 * filesystem and database steps, as a power cut or OOM kill would.
 *
 *   CRASH_DATABASE=… NIMBUS_DATA_ROOT=… CRASH_AT=trash|trashed|restore|rollback|move|version|batch-trash|batch-move bun crash-recovery.fixture.ts
 *
 * The batch ones change batch/0.txt to batch/19.txt all at once, as a batch request does, and
 * are killed partway, while the items are at different steps.
 */
import { getAccess } from "@nimbus/api/access";
import type { DriveStore } from "@nimbus/api/drive-store";
import { commitStagedFile, stageFile } from "@nimbus/api/file-content";
import { moveItem, restoreItem, trashItem } from "@nimbus/api/file-operations";
import path from "node:path";
import { openDatabase } from "./db/connection";
import { createDriveStore } from "./drive-store";

const database = process.env.CRASH_DATABASE;
const root = process.env.NIMBUS_DATA_ROOT;
const at = process.env.CRASH_AT;
if (!database || !root || !at)
  throw new Error("Set CRASH_DATABASE, NIMBUS_DATA_ROOT and CRASH_AT.");

const real = createDriveStore(openDatabase(database).db);
const crash = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("SIGKILL did not stop the process.");
};
/** Items of a batch past a step before the kill, which comes at the next one. */
const batchKill = 6;
let settled = 0;
let moved = 0;
const store: DriveStore = {
  ...real,
  // After the trash record, before the rename into trash.
  async addTrash(item) {
    const removals = await real.addTrash(item);
    return at === "trash" ? crash() : removals;
  },
  // After the rename into trash, before its pending change is settled.
  async removePendingChange(id) {
    if (at === "batch-trash" && ++settled > batchKill) crash();
    return at === "trashed" ? crash() : real.removePendingChange(id);
  },
  // After the rename out of trash, before sharing is reattached.
  async restoreTrash(id, kind) {
    return at === "restore" || at === "rollback"
      ? crash()
      : real.restoreTrash(id, kind);
  },
  // After the rename, before sharing and history are relocated.
  async movePath(from, to, settles) {
    if (at === "rollback") throw new Error("disk I/O error");
    if (at === "batch-move" && ++moved > batchKill) crash();
    return at === "move" ? crash() : real.movePath(from, to, settles);
  },
  versions: {
    ...real.versions,
    // Before the version record is written.
    async add(version) {
      return at === "version" ? crash() : real.versions.add(version);
    },
  },
};
const access = await getAccess(store, "owner");
if (at === "trash" || at === "trashed")
  await trashItem(store, access, "doc.txt");
if (at === "restore") {
  const [item] = await store.listTrash(null);
  if (!item) throw new Error("The test did not put doc.txt in trash.");
  await restoreItem(store, access, item.id);
}
if (at === "move") await moveItem(store, access, "doc.txt", "moved.txt");
// Killed while the replaced folder is being put back.
if (at === "rollback")
  await moveItem(store, access, "incoming", "replaced", {
    existing: "replace",
  });
const batch = Array.from({ length: 20 }, (_, index) => `batch/${index}.txt`);
// Started a moment apart, as a batch's items arrive, so they are at different steps.
const staggered = (work: (item: string) => Promise<unknown>) =>
  Promise.all(
    batch.map(async (item, index) => {
      await Bun.sleep(index);
      await work(item);
    }),
  );
if (at === "batch-trash")
  await staggered((item) => trashItem(store, access, item));
if (at === "batch-move")
  await staggered((item) => moveItem(store, access, item, `moved/${item}`));
if (at === "version") {
  const staged = await stageFile("new", path.join(root, "doc.txt"));
  await commitStagedFile(
    { userId: "owner", drive: store, authorize: async () => access },
    "doc.txt",
    staged,
    () => true,
  );
}
throw new Error(
  `The ${at} operation finished without reaching its crash point.`,
);
