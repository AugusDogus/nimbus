import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Access } from "@nimbus/api/access";
import type { DriveStore } from "@nimbus/api/drive-store";
import { io, runDrive } from "@nimbus/api/drive-runtime";
import { FileVersions } from "@nimbus/api/file-versions";
import type { Database } from "./db";
import { FileActivityStore } from "./file-activity-store";
import * as Panel from "./implementation/file-panel";
import type { ActivityPage } from "./contracts/details";

export type { PersonWithAccess, ActivityView } from "./contracts/details";

export const panelLayer = (store: DriveStore) =>
  Layer.succeed(Panel.Panel, {
    users: io("list users with access", () => store.listUsers()),
    groups: io("list groups with access", () => store.listGroups()),
    grants: (path) => io("list grants", () => store.grantsForPath(path)),
    sharing: (path) =>
      io("look up shared links", () => store.sharingAt([path])),
    trashedLinkTargets: (ids) =>
      io("look up link items in trash", () => store.trashedLinkTargets(ids)),
    bookmarks: (id) => io("list bookmarks", () => store.listBookmarks(id)),
    versions: (path) =>
      FileVersions.historyEffect(store.versions, path).pipe(
        Effect.map((history) => history.length),
      ),
  });

export const activityOf = (
  database: Database,
  access: Access,
  relative: string,
  page: ActivityPage,
) =>
  Panel.activityOf(
    access,
    relative,
    FileActivityStore.listEffect(database, relative, page),
  );

export const FilePanel = {
  readableItem: (access: Access, requested: string) =>
    runDrive(Panel.readableItem(access, requested)),
  sharingOf: (store: DriveStore, access: Access, relative: string) =>
    runDrive(
      Panel.sharingOf(access, relative).pipe(Effect.provide(panelLayer(store))),
    ),
  activityOf: (
    database: Database,
    store: DriveStore,
    access: Access,
    relative: string,
    page: ActivityPage,
  ) =>
    runDrive(
      activityOf(database, access, relative, page).pipe(
        Effect.provide(panelLayer(store)),
      ),
    ),
} as const;
