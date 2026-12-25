import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Preserve native mkdir and rmdir errors at the drive boundary.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspect the host directory containing the configured home folder.
import * as NodePath from "node:path";
import type { DriveStore, DriveUser } from "./drive-store";
import { driveError, io } from "./drive-runtime";
import * as Paths from "./implementation/home-paths";
import * as Provisioning from "./implementation/homes";
import { driveLayer, isFsError } from "./safe-path";

export type { HomeContainer, HomeProvisioning } from "./contracts/homes";

const names = (absolute: string) =>
  io("list home folder entries", () => NodeFSP.readdir(absolute));

const existingEntry = Effect.fn("HomeFolders.existingEntry")(function* (
  absolute: string,
) {
  const parent = NodePath.dirname(absolute);
  const siblings = yield* names(parent).pipe(
    Effect.catchIf(
      ({ cause }) => isFsError(cause, "ENOENT"),
      () => Effect.succeed([]),
    ),
  );
  const name = NodePath.basename(absolute).toLowerCase();
  const match = siblings.find((sibling) => sibling.toLowerCase() === name);
  if (match === undefined) return null;
  const held = yield* names(NodePath.join(parent, match)).pipe(
    Effect.match({
      onSuccess: (entries) => Paths.plural(entries.length, "item", "items"),
      onFailure: () => "not a readable folder",
    }),
  );
  return `the data root already has "${match}" (${held}), which Nimbus did not create`;
});

const folders = Layer.succeed(Provisioning.HomeFolders, {
  names,
  existingEntry,
  ensure: (absolute) =>
    io("ensure home container", () =>
      NodeFSP.mkdir(absolute, { recursive: true }),
    ).pipe(Effect.asVoid),
  create: (absolute) =>
    io("create home folder", () => NodeFSP.mkdir(absolute)).pipe(
      Effect.as(true),
      Effect.catchIf(
        ({ cause }) => isFsError(cause, "EEXIST"),
        () => Effect.succeed(false),
      ),
    ),
  removeEmpty: (absolute) =>
    io("remove empty home folder", () => NodeFSP.rmdir(absolute)),
});

const configured = Layer.sync(ConfigProvider.ConfigProvider, () =>
  ConfigProvider.fromEnv(),
);
const live = Layer.mergeAll(configured, driveLayer, folders);
const provisioner = Layer.merge(live, SecureRandom.layerWebCrypto);

const containerPathEffect = (value?: string) =>
  Paths.containerPath(value).pipe(Effect.provide(configured));
const containerPath = (value?: string) =>
  containerPathEffect(value).pipe(Effect.mapError(driveError), Effect.runSync);
const prepareEffect = (store: DriveStore, container?: string) =>
  Provisioning.prepare(store, container).pipe(Effect.provide(live));
const provisionEffect = (
  store: DriveStore,
  user: Pick<DriveUser, "id" | "email">,
) => Provisioning.provision(store, user).pipe(Effect.provide(provisioner));
const backfillEffect = (store: DriveStore) =>
  Provisioning.backfill(store).pipe(Effect.provide(provisioner));
const containersEffect = (store: DriveStore) =>
  Paths.containers(store).pipe(Effect.provide(configured));
const exposedByEffect = (
  store: Pick<DriveStore, "listHomes" | "listHomeContainers">,
  path: string,
) => Paths.exposedBy(store, path).pipe(Effect.provide(configured));
const sharingOverContainersEffect = (store: DriveStore) =>
  Paths.sharingOverContainers(store).pipe(Effect.provide(configured));

export const Homes = {
  spelling: Paths.spelling,
  covers: Paths.covers,
  folderName: Paths.folderName,
  containerPath,
  containerPathEffect,
  prepareEffect,
  provisionEffect,
  backfillEffect,
  protectionEffect: Paths.protection,
  protectionWithinEffect: Paths.protectionWithin,
  containersEffect,
  exposedByEffect,
  sharingOverContainersEffect,
  requireNotHomeEffect: Paths.requireNotHome,
  requireNotReservedEffect: Paths.requireNotReserved,
  prepare: (store: DriveStore, container?: string) =>
    prepareEffect(store, container).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  provision: (store: DriveStore, user: Pick<DriveUser, "id" | "email">) =>
    Effect.runPromise(provisionEffect(store, user)),
  backfill: (store: DriveStore) =>
    backfillEffect(store).pipe(Effect.mapError(driveError), Effect.runPromise),
  protection: (store: DriveStore) =>
    Paths.protection(store).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  containers: (store: DriveStore) =>
    containersEffect(store).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  exposedBy: (store: DriveStore, path: string) =>
    exposedByEffect(store, path).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  sharingOverContainers: (store: DriveStore) =>
    sharingOverContainersEffect(store).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  requireNotHome: (store: DriveStore, path: string) =>
    Paths.requireNotHome(store, path).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  requireNotReserved: (store: DriveStore, path: string) =>
    Paths.requireNotReserved(store, path).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
} as const;
