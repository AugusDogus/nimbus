import * as Effect from "effect/Effect";
import { DriveRefusal } from "../contracts/drive";
import {
  HomesExposureRefusal,
  type HomesExposure,
  type SharingKind,
} from "../contracts/home-container-sharing";
import { DriveRoot } from "../drive-root";
import type { DriveStore } from "../drive-store";
import { withSharingPolicy } from "../file-mutations";
import { Homes } from "../homes";
import { io } from "./drive";
import { plural } from "./home-paths";

const reach: Record<SharingKind, (homes: string) => string> = {
  grant: (homes) =>
    `would give the person or group access to every user's home folder (${homes})`,
  link: (homes) =>
    `would let anyone with the link open every user's home folder (${homes})`,
  uploadLink: (homes) =>
    `would let anyone with the link add files to the folder that holds every user's home folder (${homes})`,
};

const blocksNewHomes: Record<SharingKind, boolean> = {
  grant: true,
  link: true,
  uploadLink: false,
};

const noun: Record<SharingKind, string> = {
  grant: "this access",
  link: "this public link",
  uploadLink: "this upload link",
};

function where(
  path: string,
  exposure: { container: string; relation: "is" | "above" },
) {
  const name = path === "" ? DriveRoot.label : `"${path}"`;
  return exposure.relation === "is"
    ? `${name} is the folder that holds every user's home folder`
    : `${name} contains "${exposure.container}", the folder that holds every user's home folder`;
}

export function message(
  path: string,
  sharing: SharingKind,
  exposure: Exclude<HomesExposure, { kind: "none" }>,
) {
  const homes = plural(exposure.homes, "home folder", "home folders");
  if (exposure.kind === "refused")
    return `Nimbus did not create ${noun[sharing]}: ${where(path, exposure)}, so it ${reach[sharing](homes)}. Nothing was changed. Share individual folders instead, or a server administrator can turn on "Allow sharing the home folders container" in Settings, Administration.`;
  const homesStop = blocksNewHomes[sharing]
    ? ", and new accounts get no home folder while it exists"
    : "";
  return `${where(path, exposure)}, so ${noun[sharing]} ${reach[sharing](homes)}${homesStop}. Nothing was changed. Share individual folders instead, or confirm with the user and repeat the request with acknowledgeAllHomeFolders set to true.`;
}

type ExposureStore = Pick<
  DriveStore,
  "listHomes" | "listHomeContainers" | "homeContainerSharingAllowed"
>;

export const exposure = Effect.fn("HomeContainerSharing.exposure")(function* (
  store: ExposureStore,
  path: string,
) {
  const exposed = yield* Homes.exposedByEffect(store, path);
  const [container] = exposed.containers;
  if (container === undefined) return { kind: "none" } as const;
  const relation = exposed.containers.some(
    (covered) => Homes.spelling(covered) === Homes.spelling(path),
  )
    ? "is"
    : "above";
  const allowed = yield* io("read home sharing policy", () =>
    store.homeContainerSharingAllowed(),
  );
  return {
    kind: allowed ? "warn" : "refused",
    homes: exposed.homes,
    container,
    relation,
  } as const;
});

export const share = Effect.fn("HomeContainerSharing.share")(function* <
  A,
  E,
  R,
>(
  store: ExposureStore,
  path: string,
  sharing: SharingKind,
  acknowledged: boolean | undefined,
  write: Effect.Effect<A, E, R>,
) {
  const found = yield* exposure(store, path);
  if (
    found.kind === "refused" ||
    (found.kind === "warn" && acknowledged !== true)
  )
    return yield* new HomesExposureRefusal({
      exposure: found,
      message: message(path, sharing, found),
    });
  return yield* write;
});

export const setAllowed = Effect.fn("HomeContainerSharing.setAllowed")(
  function* (store: DriveStore, allowed: boolean, by: string) {
    const previous = yield* withSharingPolicy(
      io("change home sharing policy", () =>
        store.setHomeContainerSharingAllowed(allowed, by),
      ),
    );
    if (previous === "handover")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message:
          "Nimbus could not confirm that this is the only server handling requests. Sharing settings are unchanged. Try again after the update finishes.",
      });
    return previous;
  },
);
