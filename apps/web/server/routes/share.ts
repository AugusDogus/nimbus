import * as Effect from "effect/Effect";
import { runDrive } from "@nimbus/api/drive-runtime";
import { httpDriveStore } from "@/server/http-files";
import {
  archiveAccess,
  open,
  unlockShare,
} from "@/server/implementation/public-links";
import { linksLayer } from "@/server/link-access";
import { publicLink } from "@/server/public-link-runtime";

export const GET = publicLink((request, token) =>
  open(
    request,
    token,
    httpDriveStore,
    (child) => () =>
      runDrive(
        archiveAccess(request, token, child).pipe(Effect.provide(linksLayer)),
      ),
  ),
);
export const POST = publicLink(unlockShare);
