import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type { DriveFailure, SafePath } from "../contracts/drive";
import type { HomeContainer, HomeProvisioning } from "../contracts/homes";
import type { DriveStore, DriveUser } from "../drive-store";
import { withMutation } from "../file-mutations";
import { isPathError } from "../safe-path";
import { Drive, io, resolve } from "./drive";
import * as Paths from "./home-paths";
import * as VacantPath from "./vacant-path";

type ContainerStore = Pick<
  DriveStore,
  | "claimVacant"
  | "caseVariants"
  | "hasRecordsNear"
  | "addHomeContainer"
  | "listHomeContainers"
  | "sharedPaths"
>;
type Account = Pick<DriveUser, "id" | "email">;
type Step<A> = Effect.Effect<A, DriveFailure>;
export class HomeFolders extends Context.Service<
  HomeFolders,
  {
    readonly names: (absolute: string) => Step<string[]>;
    readonly ensure: (absolute: string) => Step<void>;
    readonly create: (absolute: string) => Step<boolean>;
    readonly removeEmpty: (absolute: string) => Step<void>;
    readonly existingEntry: (absolute: string) => Step<string | null>;
  }
>()("@nimbus/api/implementation/homes/HomeFolders") {}

const createParents = Effect.fn("Homes.createParents")(function* (
  store: ContainerStore,
  target: SafePath,
) {
  const drive = yield* Drive;
  const folders = yield* HomeFolders;
  const segments = target.relative.split("/").slice(0, -1);
  for (let depth = 1; depth <= segments.length; depth++) {
    const relative = segments.slice(0, depth).join("/");
    const absolute = drive.join(drive.root(), relative);
    const claim = yield* VacantPath.claim(store, { absolute, relative });
    if (claim.kind === "claimed") yield* folders.create(absolute);
  }
});

const createContainer = Effect.fn("Homes.createContainer")(function* (
  store: ContainerStore,
  target: SafePath,
  container: string,
) {
  const folders = yield* HomeFolders;
  if (!(yield* folders.create(target.absolute))) return false;
  yield* io("record new home container", () =>
    store.addHomeContainer(container),
  ).pipe(
    Effect.onError(() => Effect.ignore(folders.removeEmpty(target.absolute))),
  );
  return true;
}, Effect.uninterruptible);

export const prepare = Effect.fn("Homes.prepare")(function* (
  store: ContainerStore,
  requested?: string,
): Effect.fn.Return<HomeContainer, DriveFailure, Drive | HomeFolders> {
  const container = requested ?? (yield* Paths.containerPath(undefined));
  const refuse = (found: string[]): HomeContainer => ({
    kind: "refused",
    message: `Nimbus did not start because it cannot use "${container}" for home folders: ${found.join("; ")}. Home folders placed there could be seen by whoever already has access. No folders or sharing were changed. Set NIMBUS_HOMES_PATH to a folder that does not exist yet and is not inside a shared folder, or rename the existing "${container}" folder and remove its sharing, then restart.`,
  });
  const resolved = yield* Effect.result(resolve(container));
  if (Result.isFailure(resolved)) {
    const failure = resolved.failure;
    if (isPathError(failure)) return refuse([failure.message]);
    return yield* failure;
  }
  const target = resolved.success;
  const folders = yield* HomeFolders;
  if ((yield* Paths.listContainers(store)).includes(container)) {
    yield* createParents(store, target);
    yield* VacantPath.claim(store, target);
    yield* folders.ensure(target.absolute);
    return { kind: "ready", path: container, created: false };
  }
  const shared = yield* Paths.sharedPaths(store);
  const found = [
    ...Paths.sharingOver(container, shared),
    ...Paths.recordsWithin(container, shared),
  ];
  const existing = yield* folders.existingEntry(target.absolute);
  if (existing) found.unshift(existing);
  if (found.length) return refuse(found);
  yield* createParents(store, target);
  if (!(yield* createContainer(store, target, container)))
    return refuse([
      `"${container}" was created by something else while Nimbus was starting`,
    ]);
  return { kind: "ready", path: container, created: true };
});

const createHome = Effect.fn("Homes.createHome")(function* (
  store: DriveStore,
  user: Account,
  container: string,
) {
  const folders = yield* HomeFolders;
  const parent = yield* resolve(container);
  yield* folders.ensure(parent.absolute);
  const taken = new Set(
    (yield* folders.names(parent.absolute)).map((name) => name.toLowerCase()),
  );
  const base = Paths.folderName(user.email);
  const reserved = yield* Paths.protection(store);
  const random = yield* SecureRandom.SecureRandom;
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    if (taken.has(name) || reserved(`${container}/${name}`)) continue;
    const target = yield* resolve(`${container}/${name}`);
    if ((yield* VacantPath.claim(store, target)).kind === "occupied") continue;
    const id = yield* random.uuidV4();
    if (!(yield* folders.create(target.absolute))) continue;
    const path = target.relative;
    yield* io("save home and owner grant", () =>
      store.createHome(
        { userId: user.id, path },
        {
          id,
          path,
          subject: { type: "user", id: user.id },
          permission: "admin",
        },
      ),
    ).pipe(
      Effect.onError(() =>
        resolve(path).pipe(
          Effect.flatMap(({ absolute }) => folders.removeEmpty(absolute)),
          Effect.ignore,
        ),
      ),
    );
    return { kind: "created", path } as const;
  }
  return {
    kind: "failed",
    message: `No free folder name was found under ${container}/ for ${user.email}. The account works without a home; rename some folders in ${container}/ and restart Nimbus to retry.`,
  } as const;
});

const provisionLocked = Effect.fn("Homes.provisionLocked")(function* (
  store: DriveStore,
  user: Account,
  container: string,
) {
  const existing = yield* io("read account home", () => store.homeOf(user.id));
  if (existing) return { kind: "existing", path: existing } as const;
  if (!(yield* Paths.listContainers(store)).includes(container))
    return {
      kind: "failed",
      message: `Nimbus has not set up "${container}" for home folders, so ${user.email} got none. The account works without a home; restart Nimbus, which prepares the folder or says why it cannot.`,
    } as const;
  const sharing = Paths.sharingOver(container, yield* Paths.sharedPaths(store));
  if (sharing.length)
    return {
      kind: "failed",
      message: `Nimbus did not create a home folder for ${user.email} because "${container}" has ${sharing.join(" and ")}, which would give others access to it. The account works without a home. Remove that sharing, or set NIMBUS_HOMES_PATH to a new folder, then restart Nimbus to retry.`,
    } as const;
  return yield* createHome(store, user, container);
});

export const provision = Effect.fn("Homes.provision")(
  function* (store: DriveStore, user: Account) {
    const container = yield* Paths.containerPath(undefined);
    return yield* withMutation(
      [container],
      { userId: user.id },
      provisionLocked(store, user, container),
    );
  },
  (program, _store, user) => {
    const failed = (detail: string): HomeProvisioning => ({
      kind: "failed",
      message: `Creating a home folder for ${user.email} failed: ${detail}. The account works without a home; Nimbus retries at its next start.`,
    });
    return program.pipe(
      Effect.catchTags({
        DriveFailure: ({ cause: failure }) =>
          Effect.succeed(
            failed(
              Predicate.isError(failure) ? failure.message : String(failure),
            ),
          ),
        PathError: (failure) => Effect.succeed(failed(failure.message)),
      }),
    );
  },
);

export const backfill = Effect.fn("Homes.backfill")(function* (
  store: DriveStore,
) {
  const withHome = new Set(
    (yield* Paths.listHomes(store)).map((home) => home.userId),
  );
  const users = yield* io("list accounts for home provisioning", () =>
    store.listUsers(),
  );
  return yield* Effect.forEach(
    users.filter((user) => !withHome.has(user.id)),
    (user) => provision(store, user),
  );
});
