import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { DriveFailure, DriveRefusal } from "../contracts/drive";
import { InvalidHomeContainer } from "../contracts/homes";
import type { DriveStore, SharedPaths } from "../drive-store";
import { fileNameSchema } from "../file-name";
import { isWithinPath } from "../safe-path";
import { io } from "./drive";

const reservedWindowsNames = /^(con|prn|aux|nul|com\d|lpt\d)$/;
const configuredPath = Config.String("NIMBUS_HOMES_PATH").pipe(
  Config.withDefault("users"),
);

export const containerPath = Effect.fn("Homes.containerPath")(
  function* (input: string | undefined) {
    const value = input ?? (yield* configuredPath);
    if (value === "") return "users";
    const valid = value
      .split("/")
      .every(
        (segment) =>
          segment === segment.trim() &&
          fileNameSchema.safeParse(segment).success,
      );
    if (!valid)
      return yield* new InvalidHomeContainer({
        message: `NIMBUS_HOMES_PATH must be a folder path relative to the data root, such as users or team/users: no leading or trailing slash or spaces, no "." or ".." segments, backslashes or control characters, and not the reserved .nimbus folder. It is "${value}". Nothing was changed; fix the value and restart.`,
      });
    return value;
  },
  (program) =>
    Effect.mapError(
      program,
      (cause) =>
        new DriveFailure({
          operation: "read home folder configuration",
          cause,
        }),
    ),
);

export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

// external: Case-folding filesystems and SMB may equate compatibility spellings.
export const spelling = (path: string) =>
  path.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");

export const covers = (parent: string, child: string) =>
  isWithinPath(spelling(parent), spelling(child));

export function sharingOver(container: string, shared: SharedPaths) {
  const over = (paths: string[]) =>
    paths.filter((recorded) => covers(recorded, container)).length;
  return [
    plural(over(shared.grants), "sharing grant", "sharing grants") +
      " on it or on a folder above it",
    plural(over(shared.links), "public link", "public links") +
      " on it or on a folder above it",

    plural(over(shared.libraryFolders), "library folder", "library folders") +
      " on it or on a folder above it",
  ].filter((found) => !found.startsWith("0 "));
}

export function recordsWithin(container: string, shared: SharedPaths) {
  const within = (paths: string[]) =>
    paths.filter(
      (recorded) =>
        covers(container, recorded) &&
        spelling(recorded) !== spelling(container),
    ).length;
  const at = (paths: string[]) =>
    paths.filter((recorded) => covers(container, recorded)).length;
  return [
    plural(within(shared.grants), "sharing grant", "sharing grants") +
      " inside it",
    plural(within(shared.links), "public link", "public links") + " inside it",
    plural(within(shared.libraryFolders), "library folder", "library folders") +
      " inside it",
    plural(at(shared.fileRequests), "upload link", "upload links") +
      " on it or inside it",
    plural(at(shared.bookmarks), "bookmark", "bookmarks") +
      " on it or inside it",
  ].filter((found) => !found.startsWith("0 "));
}

export function folderName(email: string) {
  const local = email.slice(
    0,
    Math.max(0, email.lastIndexOf("@")) || email.length,
  );
  const name = local
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  if (!name) return "user";
  return reservedWindowsNames.test(name) ? `${name}-home` : name;
}

export const listHomes = (store: Pick<DriveStore, "listHomes">) =>
  io("list account homes", () => store.listHomes());

export const listContainers = (store: Pick<DriveStore, "listHomeContainers">) =>
  io("list home containers", () => store.listHomeContainers());

export const sharedPaths = (store: Pick<DriveStore, "sharedPaths">) =>
  io("read shared paths", () => store.sharedPaths());

const protectedSpellings = Effect.fn("Homes.protectedSpellings")(function* (
  store: Pick<DriveStore, "listHomes" | "listHomeContainers">,
) {
  const protectedPaths = [
    ...(yield* listHomes(store)).map((home) => home.path),
    ...(yield* listContainers(store)),
  ];

  const covering = new Set<string>();
  for (const protectedPath of protectedPaths) {
    const lower = spelling(protectedPath);
    covering.add("");
    for (
      let slash = lower.indexOf("/");
      slash !== -1;
      slash = lower.indexOf("/", slash + 1)
    )
      covering.add(lower.slice(0, slash));
    covering.add(lower);
  }
  return covering;
});

type ProtectionStore = Parameters<typeof protectedSpellings>[0];

export const protection = Effect.fn("Homes.protection")(function* (
  store: ProtectionStore,
) {
  const covering = yield* protectedSpellings(store);
  return (path: string) => covering.has(spelling(path));
});

export const protectionWithin = Effect.fn("Homes.protectionWithin")(function* (
  store: ProtectionStore,
  folder: string,
) {
  const covering = yield* protectedSpellings(store);
  const prefix = folder ? `${spelling(folder)}/` : "";
  // external: One name can spell a deeper path, as U+FF0F becomes "/", so keep every descendant.
  const inside = new Set<string>();
  for (const path of covering)
    if (path.length > prefix.length && path.startsWith(prefix))
      inside.add(path.slice(prefix.length));
  if (inside.size === 0) return () => false;
  return (name: string) => inside.has(spelling(name));
});

export const containers = Effect.fn("Homes.containers")(function* (
  store: Pick<DriveStore, "listHomeContainers">,
) {
  const configured = yield* containerPath(undefined);
  const recorded = yield* listContainers(store);
  return recorded.includes(configured) ? recorded : [...recorded, configured];
});

export const exposedBy = Effect.fn("Homes.exposedBy")(function* (
  store: Pick<DriveStore, "listHomes" | "listHomeContainers">,
  path: string,
) {
  const covered = (yield* containers(store)).filter((container) =>
    covers(path, container),
  );
  if (!covered.length) return { containers: covered, homes: 0 };
  const homes = (yield* listHomes(store)).filter((home) =>
    covered.some((container) => covers(container, home.path)),
  ).length;
  return { containers: covered, homes };
});

export const sharingOverContainers = Effect.fn("Homes.sharingOverContainers")(
  function* (store: DriveStore) {
    const all = yield* containers(store);
    const shared = yield* sharedPaths(store);
    const over = new Set(
      [...shared.grants, ...shared.links, ...shared.fileRequests].filter(
        (recorded) => all.some((container) => covers(recorded, container)),
      ),
    );
    return yield* io("list home container sharing", () =>
      store.sharingAt([...over]),
    );
  },
);

export const requireNotHome = Effect.fn("Homes.requireNotHome")(function* (
  store: DriveStore,
  path: string,
) {
  if ((yield* protection(store))(path))
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message:
        "This is a personal home folder or the folder that holds them, or contains one, so it cannot be renamed, moved, or deleted. Its contents can be changed. A server administrator can remove an account first; its files stay in place.",
    });
});

export const requireNotReserved = Effect.fn("Homes.requireNotReserved")(
  function* (store: DriveStore, path: string) {
    if ((yield* protection(store))(path))
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message:
          "This name and place are reserved for a personal home folder or the folder that holds them, so nothing can be moved or restored there. Nothing was changed. Choose another name or folder.",
      });
  },
);
