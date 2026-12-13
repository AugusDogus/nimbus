import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  io,
  type Drive,
  type DriveFailure,
  type DriveRefusal,
  type PathError,
} from "@nimbus/api/drive-runtime";
import { LinkPassword } from "./implementation/link-password";
import type { Links } from "./implementation/links";
import { linksLayer } from "./link-access";
import { serveHttp } from "./http-files";

const live = Layer.merge(
  linksLayer,
  Layer.succeed(LinkPassword, {
    verify: (password, hash) =>
      io("verify public link password", () =>
        Bun.password.verify(Redacted.value(password), hash),
      ),
  }),
);

type Context = { params: Promise<{ token: string }> };

export const publicLink =
  (
    handle: (
      request: Request,
      token: string,
    ) => Effect.Effect<
      Response,
      DriveFailure | DriveRefusal | PathError,
      Drive | Links | LinkPassword
    >,
  ) =>
  (request: Request, context: Context) =>
    serveHttp(
      io("read public link token", () => context.params).pipe(
        Effect.flatMap(({ token }) => handle(request, token)),
        Effect.provide(live),
      ),
    );
