import { historyInput, restoreInput } from "./contracts/versions";
import { runDrive } from "./drive-runtime";
import * as Versions from "./implementation/versions";
import * as History from "./implementation/version-history";
import { protectedProcedure, router } from "./index";

export const readableFile = (
  ...args: Parameters<typeof Versions.readableFile>
) => runDrive(Versions.readableFile(...args));

export const versionsRouter = router({
  list: protectedProcedure
    .input(historyInput)
    .query(({ ctx, input }) =>
      runDrive(History.history(ctx.drive, ctx.access, input.path)),
    ),
  restore: protectedProcedure
    .input(restoreInput)
    .mutation(({ ctx, input }) =>
      runDrive(History.restore(ctx.drive, ctx.access, input.path, input.id)),
    ),
});
