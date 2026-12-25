import * as Layer from "effect/Layer";
import { lookupAccess } from "@nimbus/api/access";
import { io } from "@nimbus/api/drive-runtime";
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
