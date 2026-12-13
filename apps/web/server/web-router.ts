import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { protectedProcedure, publicProcedure, router, t } from "@nimbus/api";
import {
  driveError,
  type DriveFailure,
  type DriveRefusal,
} from "@nimbus/api/drive-runtime";
import { appRouter } from "@nimbus/api/routers";
import { oidcConfig } from "@/lib/oidc-config";
import { makeAccountStore } from "./account-store";
import { AuditFilters } from "./contracts/account";
import { db } from "./db";
import * as Account from "./implementation/account";
import { mailConfig } from "./mail";
import { librariesRouter } from "./libraries/libraries-router";
import { appearanceRouter } from "./appearance/appearance-router";
import { detailsRouter } from "./details-router";

const accountLayer = Layer.succeed(Account.AccountStore, makeAccountStore(db));
const run = <A>(
  operation: Effect.Effect<
    A,
    DriveFailure | DriveRefusal,
    Account.AccountStore
  >,
) =>
  operation.pipe(
    Effect.provide(accountLayer),
    Effect.mapError(driveError),
    Effect.runPromise,
  );

const webOnlyRouter = router({
  signIn: router({
    options: publicProcedure.query(() =>
      run(
        Account.options(
          oidcConfig.kind === "oidc" ? oidcConfig.label : null,
          mailConfig.kind === "smtp",
        ),
      ),
    ),
  }),
  account: router({
    overview: publicProcedure.query(({ ctx }) =>
      run(Account.overview(ctx.session)),
    ),
  }),
  mcp: router({
    settings: protectedProcedure.query(({ ctx }) =>
      run(Account.settings(ctx.access.user.id)),
    ),
  }),
  libraries: librariesRouter,
  appearance: appearanceRouter,
  details: detailsRouter,
  audit: router({
    list: protectedProcedure
      .input(Schema.toStandardSchemaV1(AuditFilters))
      .query(({ ctx, input }) => run(Account.audit(ctx.access.isAdmin, input))),
  }),
});

export const webRouter = t.mergeRouters(appRouter, webOnlyRouter);
export type WebRouter = typeof webRouter;
export const createWebCaller = t.createCallerFactory(webRouter);
