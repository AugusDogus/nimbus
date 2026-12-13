import * as Effect from "effect/Effect";
import {
  io,
  runDrive,
  type Drive,
  type DriveFailure,
  type DriveRefusal,
  type PathError,
} from "@nimbus/api/drive-runtime";
import * as Views from "./implementation/preview-views";
import { httpError } from "./http-error";

const previewError = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError"
    ? new Response(null, { status: 499 })
    : httpError(error);

export const servePreview = (
  program: Effect.Effect<
    Response,
    DriveFailure | DriveRefusal | PathError,
    Drive
  >,
) => runDrive(program).catch(previewError);

type Route = (
  request: Request,
  authorize: Views.Authorization,
) => Effect.Effect<
  Response,
  DriveFailure | DriveRefusal | PathError,
  Drive | Views.PreviewViews
>;

export function previewRoute(route: Route) {
  const handle = (
    request: Request,
    authorize: Views.Authorization,
    store: Views.Store,
  ) =>
    servePreview(
      route(request, authorize).pipe(Effect.provide(Views.layer(store))),
    );
  const serve = (
    request: Request,
    authorize: (url: URL) => Promise<Views.Authorized | Response>,
    store: Views.Store,
  ) =>
    handle(
      request,
      (url) => io("authorize preview", () => authorize(url)),
      store,
    );
  return { handle, serve };
}
