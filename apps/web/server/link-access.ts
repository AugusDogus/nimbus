import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { lookupAccess } from "@nimbus/api/access";
import { io, runDrive, driveError } from "@nimbus/api/drive-runtime";
import { httpDriveStore as store } from "./http-files";
import * as Links from "./implementation/links";

export const linksLayer = Layer.succeed(Links.Links, {
  share: (token) => io("read public share", () => store.getShare(token)),
  revoked: (token) =>
    io("check revoked share", () => store.wasShareRevoked(token)),
  request: (lookup) =>
    io("read upload link", () =>
      lookup.token !== undefined
        ? store.fileRequests.getByToken(lookup.token)
        : store.fileRequests.getById(lookup.id),
    ),
  access: (id) => lookupAccess(store, id),
});

// external: A counted transfer may still continue after the last available download.
export const getPublicShare = (
  token: string,
  { exhausted }: { exhausted: "allow" | "refuse" } = { exhausted: "refuse" },
) =>
  Links.download(token, exhausted).pipe(
    Effect.provide(linksLayer),
    Effect.mapError(driveError),
    Effect.runPromise,
  );

export const activeFileRequest = (lookup: Links.Lookup) =>
  runDrive(Links.upload(lookup).pipe(Effect.provide(linksLayer)));
