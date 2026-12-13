import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { Access } from "@nimbus/api/access";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import { DeviceRefusal } from "../contracts/library";
import type { LibraryScope } from "../libraries/library-access";
import type { PairedDevice } from "../libraries/paired-devices";

type Read<A> = Effect.Effect<A, DriveFailure>;

export class LibraryReader extends Context.Service<
  LibraryReader,
  {
    readonly library: (
      id: string,
      ownerId?: string,
    ) => Read<(LibraryScope["library"] & { ownerId: string }) | undefined>;
    readonly owner: (id: string) => Read<Access | null>;
    readonly folders: (id: string) => Read<string[]>;
    readonly serving: (
      owner: Access,
      folders: readonly string[],
    ) => Read<string[]>;
    readonly confined: (owner: Access, folders: readonly string[]) => Access;
  }
>()("@nimbus/web/server/implementation/library-access/LibraryReader") {}

const revoked = new DeviceRefusal({
  error: {
    code: "token_revoked",
    message:
      "This device's library or account is no longer available. Pair the device again.",
  },
});

export const targetOf = Effect.fn("LibraryAccess.targetOf")(function* (
  id: string,
) {
  const store = yield* LibraryReader;
  const library = yield* store.library(id);
  if (!library) return { folders: [] };
  const configured = yield* store.folders(id);
  const owner = yield* store.owner(library.ownerId);
  return { folders: owner ? yield* store.serving(owner, configured) : [] };
});

export const forDevice = Effect.fn("LibraryAccess.forDevice")(function* (
  device: PairedDevice,
) {
  const store = yield* LibraryReader;
  const row = yield* store.library(device.libraryId, device.ownerId);
  if (!row) return yield* revoked;
  const owner = yield* store.owner(device.ownerId);
  if (!owner) return yield* revoked;
  const configured = yield* store.folders(row.id);
  const folders = yield* store.serving(owner, configured);
  const { ownerId, ...library } = row;
  return { device, library, folders, access: store.confined(owner, folders) };
});
