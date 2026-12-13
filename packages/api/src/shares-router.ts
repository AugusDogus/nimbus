import * as Contract from "./contracts/sharing";
import * as Shares from "./implementation/shares";
import { create } from "./implementation/sharing";
import { protectedProcedure, router } from "./index";
import { runSharing } from "./sharing-runtime";

export const sharesRouter = router({
  list: protectedProcedure.query(({ ctx }) =>
    runSharing(Shares.list(ctx.drive, ctx.access.user.id)),
  ),
  forItem: protectedProcedure
    .input(Contract.path)
    .query(({ ctx, input }) =>
      runSharing(Shares.forItem(ctx.drive, ctx.access, input.path)),
    ),
  create: protectedProcedure
    .input(Contract.createShare)
    .mutation(({ ctx, input }) =>
      runSharing(create(ctx.drive, ctx.access, { kind: "link", input })),
    ),
  update: protectedProcedure
    .input(Contract.updateShare)
    .mutation(({ ctx, input }) =>
      runSharing(Shares.update(ctx.drive, ctx.access.user.id, input)),
    ),
  revoke: protectedProcedure
    .input(Contract.revoke)
    .mutation(({ ctx, input }) =>
      runSharing(Shares.revoke(ctx.drive, ctx.access.user.id, input.id)),
    ),
});
