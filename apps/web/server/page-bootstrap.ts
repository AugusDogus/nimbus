import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createContextEffect } from "@nimbus/api/context";
import { driveError, io } from "@nimbus/api/drive-runtime";
import { sessionReader } from "@/lib/auth";
import { fileListInput } from "@/lib/file-list-request";
import { parseSignedIn } from "@/lib/session-query";
import { preferencesStore } from "./preferences";
import type { PageKind } from "./route-preloads";
import { driveStore } from "./services";
import { createWebCaller } from "./web-router";
import { load, PageReader } from "./implementation/page-bootstrap";

export type { FolderHolds } from "./contracts/page-bootstrap";
export type PageBootstrap = Effect.Success<ReturnType<typeof load>>;

const forRequestEffect = Effect.fn("PageBootstrap.forRequest")(function* (
  request: Request,
) {
  const context = yield* createContextEffect({
    auth: sessionReader,
    headers: request.headers,
    preferences: preferencesStore,
    drive: driveStore,
  });
  return {
    caller: createWebCaller(context),
    session: parseSignedIn(context.session) ?? undefined,
  };
});

// The listing uses the visitor's tRPC caller and the same access checks as the browser.
const reader = Layer.succeed(PageReader, {
  read: Effect.fn("PageBootstrap.read")(function* (request: Request) {
    const { caller, session } = yield* forRequestEffect(request);
    return {
      session,
      prefs: io("load browsing preferences", () => caller.prefs.get()),
      me: io("load account details", () => caller.access.me()),
      icons: io("load account icon theme", () => caller.appearance.icons()),
      folders: (folder: string) =>
        io("read folder for page skeleton", () =>
          caller.files.list(fileListInput(folder, false)),
        ).pipe(Effect.map((listing) => listing.folders)),
    };
  }),
});
const loadEffect = (request: Request, kind: PageKind | null) =>
  load(request, kind).pipe(Effect.provide(reader));

export const PageBootstrap = {
  forRequestEffect,
  forRequest: (request: Request) =>
    forRequestEffect(request).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
  loadEffect,
  load: (request: Request, kind: PageKind | null) =>
    loadEffect(request, kind).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
} as const;
