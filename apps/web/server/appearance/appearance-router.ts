import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { protectedProcedure, router } from "@nimbus/api";
import {
  driveError,
  check,
  type DriveFailure,
  DriveRefusal,
} from "@nimbus/api/drive-runtime";
import { allowedOrigins } from "@/lib/auth";
import { ThemePreferences } from "@/lib/theme-preferences";
import { db } from "../db";
import { RequestOrigin } from "../request-origin";
import { ColorThemes, themeChangeSchema } from "./color-themes";
import { IconThemeImport } from "../icon-themes/icon-theme-import";
import { IconThemeLibrary } from "../icon-themes/icon-theme-library";
import { OpenVsxClient } from "../icon-themes/open-vsx-client";
import * as Appearance from "../implementation/appearance";
import * as Input from "../contracts/appearance";

const fromNimbusPage = protectedProcedure.use(({ ctx, next }) => {
  if (!RequestOrigin.fromNimbus(ctx, allowedOrigins))
    return run(
      new DriveRefusal({
        code: "FORBIDDEN",
        message:
          "This request did not come from a Nimbus page. Nothing was changed.",
      }),
    );
  return next();
});

const colors = Layer.succeed(Appearance.Colors, {
  get: (userId) =>
    check("read color themes", () => ColorThemes.get(db, userId)),
  change: (userId, change) =>
    check("change color themes", () => ColorThemes.change(db, userId, change)),
  migrate: (userId, local) =>
    check("migrate color themes", () => ColorThemes.migrate(db, userId, local)),
});

const run = <A>(
  operation: Effect.Effect<A, DriveFailure | DriveRefusal, Appearance.Colors>,
) =>
  operation.pipe(
    Effect.provide(colors),
    Effect.mapError(driveError),
    Effect.runPromise,
  );

export const appearanceRouter = router({
  icons: protectedProcedure.query(({ ctx }) =>
    run(IconThemeLibrary.currentEffect(ctx.access.user.id)),
  ),
  iconSets: protectedProcedure.query(({ ctx }) =>
    run(IconThemeLibrary.listEffect(ctx.access.user.id)),
  ),
  chooseIcons: fromNimbusPage
    .input(Input.themeId)
    .mutation(({ ctx, input }) =>
      run(IconThemeLibrary.chooseEffect(ctx.access.user.id, input.id)),
    ),
  searchIconSets: fromNimbusPage
    .input(Input.search)
    .query(({ input, signal }) =>
      run(OpenVsxClient.searchEffect(input.query, signal)),
    ),
  importIconSets: fromNimbusPage
    .input(Input.extension)
    .mutation(({ ctx, input }) =>
      run(
        IconThemeImport.importEffect(
          ctx.access.user.id,
          input.namespace,
          input.name,
        ),
      ),
    ),
  removeIconSet: fromNimbusPage
    .input(Input.themeId)
    .mutation(({ ctx, input }) =>
      run(IconThemeLibrary.removeEffect(ctx.access.user.id, input.id)),
    ),
  colorThemes: protectedProcedure.query(({ ctx }) =>
    run(Appearance.colorThemes(ctx.access.user.id)),
  ),
  changeColorThemes: fromNimbusPage
    .input(themeChangeSchema)
    .mutation(({ ctx, input }) =>
      run(Appearance.changeColorThemes(ctx.access.user.id, input)),
    ),
  migrateColorThemes: fromNimbusPage
    .input(ThemePreferences.schema)
    .mutation(({ ctx, input }) =>
      run(Appearance.migrateColorThemes(ctx.access.user.id, input)),
    ),
});
