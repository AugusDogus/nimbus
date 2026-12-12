import * as Effect from "effect/Effect";
import { authorize } from "@nimbus/api/session";
import { driveError, io } from "@nimbus/api/drive-runtime";
import { sessions } from "@/lib/auth";
import { db } from "./db";
import { createDriveStore } from "./drive-store";

export const httpDriveStore = createDriveStore(db);

export const requestAccess = (request: Request) =>
  io("read signed-in session", () => sessions.get(request.headers)).pipe(
    Effect.flatMap((session) =>
      authorize(httpDriveStore, session, "Sign in to access your drive."),
    ),
    Effect.map((account) => account.access),
    Effect.mapError(driveError),
    Effect.runPromise,
  );

export { httpError } from "./http-error";
