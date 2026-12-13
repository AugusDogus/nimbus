import * as Effect from "effect/Effect";
import { authorize } from "@nimbus/api/session";
import {
  authorizeAdmin,
  io,
  runDrive,
  type Drive,
  type driveError,
} from "@nimbus/api/drive-runtime";
import { sessions } from "@/lib/auth";
import { db } from "./db";
import { createDriveStore } from "./drive-store";
import { httpError } from "./http-error";

export const httpDriveStore = createDriveStore(db);

export const requestAccessEffect = Effect.fn("HttpFiles.requestAccess")(
  function* (request: Request) {
    const session = yield* io("read signed-in session", () =>
      sessions.get(request.headers),
    );
    const account = yield* authorize(
      httpDriveStore,
      session,
      "Sign in to access your drive.",
    );
    return account.access;
  },
);

export const requestAdminEffect = (request: Request) =>
  requestAccessEffect(request).pipe(Effect.tap(authorizeAdmin));

export const requestAccess = (request: Request) =>
  runDrive(requestAccessEffect(request));

export const serveHttp = (
  program: Effect.Effect<Response, Parameters<typeof driveError>[0], Drive>,
) => runDrive(program).catch(httpError);

export { httpError };
