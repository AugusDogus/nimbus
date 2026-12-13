import * as Contract from "./contracts/home-container-sharing";
import { path } from "./contracts/sharing";
import * as Homes from "./implementation/home-sharing";
import { protectedProcedure } from "./index";
import { runSharing } from "./sharing-runtime";

export const homeContainerSharingProcedures = {
  homeFoldersExposure: protectedProcedure
    .input(path)
    .query(({ ctx, input }) =>
      runSharing(Homes.inspect(ctx.drive, ctx.access, input.path)),
    ),
  homeContainerSharing: protectedProcedure.query(({ ctx }) =>
    runSharing(Homes.review(ctx.drive, ctx.access)),
  ),
  setHomeContainerSharing: protectedProcedure
    .input(Contract.change)
    .mutation(({ ctx, input }) =>
      runSharing(
        Homes.change(ctx.drive, ctx.access, ctx.ownSession, input.allowed),
      ),
    ),
  removeHomeContainerSharing: protectedProcedure
    .input(Contract.remove)
    .mutation(({ ctx, input }) =>
      runSharing(Homes.remove(ctx.drive, ctx.access, input)),
    ),
};
