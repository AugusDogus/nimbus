import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { lookupAccess, permissionFor, type Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import { nameTakenMessage } from "../contracts/transfers";
import type { DriveStore } from "../drive-store";
import { publishFileEvent } from "../file-events";
import { withMutation } from "../file-mutations";
import { isFsError } from "../safe-path";
import { authorize } from "./access";
import { Drive, check, existing, locate, resolve } from "./drive";
import { TransferFiles } from "./transfer-files";
import { claim } from "./vacant-path";

export const joinPath = (folder: string, name: string) =>
  folder ? `${folder}/${name}` : name;

export const requireFolder = Effect.fn("Folders.requireFolder")(function* (
  relative: string,
) {
  const folder = yield* existing(relative);
  if (!folder.stats.isDirectory())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose a folder as the destination.",
    });
});

export const destination = Effect.fn("Folders.destination")(function* (
  access: Access,
  requested: string,
) {
  const drive = yield* Drive;
  const { relative } = yield* drive.locate(requested);
  if (!access.canBrowse(relative))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "You do not have access to this folder. Ask its owner to share it with you.",
    });
  yield* requireFolder(relative);
  return { path: relative, permission: permissionFor(access, relative) };
});

const taken = () =>
  new DriveRefusal({
    code: "CONFLICT",
    message: nameTakenMessage,
  });

const createLocked = Effect.fn("Folders.createLocked")(function* (
  store: DriveStore,
  userId: string,
  parent: string,
  relative: string,
) {
  const files = yield* TransferFiles;
  const current = yield* lookupAccess(store, userId);
  yield* authorize(current, relative, "write");
  const target = yield* resolve(relative);
  yield* requireFolder(parent);
  if ((yield* claim(store, target)).kind === "occupied") return yield* taken();
  yield* files
    .mkdir(target.absolute)
    .pipe(Effect.catchIf(({ cause }) => isFsError(cause, "EEXIST"), taken));
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish folder creation", () =>
    publishFileEvent({ path: target.absolute, event: "rename", ts }),
  );
});

export const create = Effect.fn("Folders.create")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
  name: string,
) {
  const parent = yield* locate(requested);
  const relative = joinPath(parent.relative, name);
  // external: WebDAV lock conflicts must not disclose unwritable paths.
  yield* authorize(access, relative, "write");
  const userId = access.user.id;
  yield* withMutation(
    [relative],
    { userId },
    createLocked(store, userId, parent.relative, relative),
  );
  return { name, path: relative };
});
