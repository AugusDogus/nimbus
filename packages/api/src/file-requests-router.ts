import * as Contract from "./contracts/sharing";
import * as Requests from "./implementation/file-requests";
import { create } from "./implementation/sharing";
import { protectedProcedure, router } from "./index";
import { runSharing } from "./sharing-runtime";

export const fileRequestsRouter = router({
  list: protectedProcedure.query(({ ctx }) =>
    runSharing(Requests.list(ctx.drive.fileRequests, ctx.access.user.id)),
  ),
  create: protectedProcedure
    .input(Contract.createRequest)
    .mutation(({ ctx, input }) =>
      runSharing(create(ctx.drive, ctx.access, { kind: "uploadLink", input })),
    ),
  update: protectedProcedure
    .input(Contract.updateRequest)
    .mutation(({ ctx, input }) =>
      runSharing(Requests.update(ctx.drive.fileRequests, ctx.access, input)),
    ),
  revoke: protectedProcedure
    .input(Contract.revoke)
    .mutation(({ ctx, input }) =>
      runSharing(Requests.revoke(ctx.drive.fileRequests, ctx.access, input.id)),
    ),
});
