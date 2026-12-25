import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { permissionFor, type Access } from "../access";
import type * as Contract from "../contracts/catalog";
import { DriveRefusal } from "../contracts/drive";
import type { DriveStore } from "../drive-store";
import { Homes } from "../homes";
import { isWithinPath } from "../safe-path";
import { entry, io, resolve } from "./drive";
import * as Search from "./search";

const listBookmarks = (store: DriveStore, access: Access) =>
  io("read bookmarks", () => store.listBookmarks(access.user.id));

const history = Effect.fn("Catalog.history")(function* (
  store: DriveStore,
  access: Access,
) {
  const bookmarks = yield* listBookmarks(store, access);
  return [...bookmarks]
    .sort(
      (a, b) =>
        Number(b.starred) - Number(a.starred) || b.accessedAt - a.accessedAt,
    )
    .slice(0, 500)
    .map(({ path, accessedAt, visits, starred }) => ({
      path,
      openedAt: accessedAt,
      visits,
      starred,
    }));
});

const annotate = Effect.fn("Catalog.annotate")(function* (
  store: DriveStore,
  access: Access,
) {
  const isFixed = yield* Homes.protectionEffect(store);
  return <A extends { path: string }>(item: A) => ({
    ...item,
    permission: permissionFor(access, item.path),
    fixed: isFixed(item.path),
  });
});

const present = (path: string) =>
  entry(path).pipe(
    Effect.catchIf(
      (error) =>
        Predicate.isTagged(error, "DriveRefusal") && error.code === "NOT_FOUND",
      () => Effect.succeed(null),
    ),
  );

export const shared = Effect.fn("Catalog.shared")(function* (
  store: DriveStore,
  access: Access,
) {
  const decorate = yield* annotate(store, access);
  const home = yield* io("read caller's home", () =>
    store.homeOf(access.user.id),
  );
  const homes = yield* io("read home folders", () => store.listHomes());
  const users = yield* io("read home owners", () => store.listUsers());
  const names = new Map(users.map((user) => [user.id, user.name]));
  const entries = [];
  for (const path of new Set(access.grants.map((grant) => grant.path))) {
    if (home !== null && isWithinPath(home, path)) continue;
    const item = yield* present(path);
    if (!item) continue;
    const holder = homes.find((each) => isWithinPath(each.path, path));
    entries.push({
      ...decorate(item),
      owner: holder ? (names.get(holder.userId) ?? null) : null,
    });
  }
  return entries;
});

// external: Resolving a hidden folder would reveal whether it contains a symlink.
export const root = Effect.fn("Catalog.root")(function* (
  access: Pick<Access, "canBrowse">,
  requested: string,
) {
  const path = yield* Path.Path;
  const written = path.normalize(requested).replace(/^(\.\/|\/)+|\/+$/g, "");
  const relative = written === "." ? "" : written;
  const outside = relative === ".." || relative.startsWith("../");
  if (!outside && !access.canBrowse(relative)) return null;
  return yield* resolve(requested);
});

export const search = Effect.fn("Catalog.search")(function* (
  store: DriveStore,
  access: Access,
  input: Contract.Search,
  signal?: AbortSignal,
) {
  const target = yield* root(access, input.path);
  if (!target)
    return {
      entries: [],
      truncated: false,
      total: 0,
      next: null,
      restarted: false,
      complete: true,
    };
  const result = yield* Search.entries(
    access,
    target.relative,
    input.query,
    input.limit,
    {
      depth: input.depth,
      cursor: input.cursor,
      history: yield* history(store, access),
      signal,
    },
  );
  const decorate = yield* annotate(store, access);
  return { ...result, entries: result.entries.map(decorate) };
});

export const text = Effect.fn("Catalog.text")(function* (
  store: DriveStore,
  access: Access,
  input: Contract.Text,
  signal?: AbortSignal,
) {
  const target = yield* root(access, input.path);
  if (!target)
    return {
      entries: [],
      total: 0,
      more: false,
      complete: true,
      ranking: "words" as const,
    };
  const result = yield* Search.content(
    access,
    target.relative,
    input.query,
    input,
    signal,
  );
  const decorate = yield* annotate(store, access);
  return { ...result, entries: result.entries.map(decorate) };
});

export const destinations = Effect.fn("Catalog.destinations")(function* (
  store: DriveStore,
  access: Access,
  input: Contract.Destinations,
  signal?: AbortSignal,
) {
  const result = yield* Search.entries(access, "", input.query, input.limit, {
    depth: "full",
    history: yield* history(store, access),
    signal,
    find: "destinations",
  });
  const decorate = yield* annotate(store, access);
  return {
    complete: result.complete,
    truncated: result.truncated,
    entries: result.entries.flatMap((item) =>
      item.type === "dir"
        ? [decorate({ name: item.name, path: item.path })]
        : [],
    ),
  };
});

export const bookmarks = Effect.fn("Catalog.bookmarks")(function* (
  store: DriveStore,
  access: Access,
) {
  const decorate = yield* annotate(store, access);
  const results = [];
  for (const bookmark of yield* listBookmarks(store, access)) {
    if (!access.canBrowse(bookmark.path)) continue;
    const item = yield* present(bookmark.path);
    if (item)
      results.push({
        ...decorate(item),
        starred: bookmark.starred,
        accessedAt: bookmark.accessedAt,
      });
  }
  return results.sort((a, b) => b.accessedAt - a.accessedAt);
});

export const bookmark = Effect.fn("Catalog.bookmark")(function* (
  store: Pick<DriveStore, "recordBookmark">,
  access: Pick<Access, "canBrowse" | "user">,
  input: Contract.Bookmark,
) {
  const target = yield* resolve(input.path);
  if (!access.canBrowse(target.relative))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message: "This folder is not shared with you.",
    });
  yield* entry(target.relative);
  const now = yield* Clock.currentTimeMillis;
  yield* io("record bookmark", () =>
    store.recordBookmark(
      access.user.id,
      target.relative,
      input.starred === undefined
        ? { type: "open" }
        : { type: "star", starred: input.starred },
      now,
    ),
  );
});
