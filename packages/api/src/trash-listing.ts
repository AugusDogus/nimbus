import * as Effect from "effect/Effect";
import { runDrive } from "./drive-runtime";
import * as Trash from "./implementation/trash";
import { transferLayer } from "./transfer-host";

export type { ListedTrashItem } from "./implementation/trash";

const listEffect = (...args: Parameters<typeof Trash.list>) =>
  Trash.list(...args).pipe(Effect.provide(transferLayer));

const list = (...args: Parameters<typeof Trash.list>) =>
  runDrive(listEffect(...args));

export const TrashListing = { list, listEffect } as const;
