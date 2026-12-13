import type { Access } from "./access";
import * as Drive from "./implementation/drive";
import { runDrive } from "./drive-runtime";

export type { FileEntry, StatedEntry } from "./contracts/drive";
export {
  entry as entryAtEffect,
  list as readDirectoryEffect,
} from "./implementation/drive";
export const entryAt = (requested: string) => runDrive(Drive.entry(requested));
export const readDirectory = (
  requested: string,
  access: Pick<Access, "canBrowse">,
) => runDrive(Drive.list(requested, access));
