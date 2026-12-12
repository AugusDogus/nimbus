import * as Effect from "effect/Effect";
import type { Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { DriveStore } from "../drive-store";
import { FileListing, type ListedEntry } from "../file-listing";
import { FolderAccess } from "../folder-access";
import { Homes } from "../homes";
import { Drive, children, detailed, existing, io } from "./drive";

export const listing = Effect.fn("Drive.listing")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
  includeStats: boolean,
) {
  const drive = yield* Drive;
  const { relative } = yield* drive.locate(requested);
  if (!access.canBrowse(relative))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "You do not have access to this folder. Ask its owner to share it with you.",
    });
  const isFixed = yield* io("read protected home folders", () =>
    Homes.protection(store),
  );
  const { permissionOf } = FolderAccess.of(access, relative);
  const visible = (name: string) => permissionOf(name) !== null;
  // external: A folder may have changed while the store was loading home protections.
  const directory = yield* existing(relative);
  if (!directory.stats.isDirectory())
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message: "This path is not a folder.",
    });
  const files = includeStats
    ? yield* detailed(directory, visible)
    : yield* children(directory, visible);
  const prefix = relative ? `${relative}/` : "";
  const entries: Omit<ListedEntry, "path">[] = [];
  for (const file of files) {
    const permission = permissionOf(file.name);
    if (!permission) continue;
    entries.push({
      name: file.name,
      type: file.type,
      permission,
      fixed: isFixed(prefix + file.name),
      mtime: file.mtime,
      size: file.size,
    });
  }
  return FileListing.encode(relative, entries, includeStats);
});
