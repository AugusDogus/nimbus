import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { auditUser, recordAudit } from "./audit";
import * as Contract from "./contracts/management";
import { check, runDrive } from "./drive-runtime";
import { ActivityActor, FileActivityQueue } from "./file-activity";
import {
  getOwnedTrashEffect,
  purgeItemEffect,
  restoreItemEffect,
} from "./file-operations";
import { mapHomesExposure } from "./home-container-sharing";
import { homeContainerSharingProcedures } from "./home-container-sharing-router";
import * as Management from "./implementation/management";
import { protectedProcedure, router } from "./index";
import { emptyTrashEffect } from "./trash-empty";
import { TrashListing } from "./trash-listing";

const events = Layer.succeed(Management.ManagementEvents, {
  grantChanged: (user, { path, subject, permission }, action) =>
    check("record grant change", () => {
      FileActivityQueue.record(path, ActivityActor.of(user), {
        action: action === "grant.added" ? "access_added" : "access_removed",
        subject,
        permission,
      });
      recordAudit({
        action,
        actor: auditUser(user),
        target: { type: "path", id: path },
        details: {
          subjectType: subject.type,
          subjectId: subject.id,
          permission,
        },
      });
    }),
  groupSaved: (user, group, created) =>
    check("audit group save", () =>
      recordAudit({
        action: "group.saved",
        actor: auditUser(user),
        target: { type: "group", id: group.id, label: group.name },
        details: { created, members: group.memberIds.join(",") },
      }),
    ),
  groupRemoved: (user, group) =>
    check("audit group removal", () =>
      recordAudit({
        action: "group.removed",
        actor: auditUser(user),
        target: { type: "group", id: group.id, label: group.name },
      }),
    ),
});
const creation = Layer.merge(events, SecureRandom.layerWebCrypto);

export const managementRouter = router({
  ...homeContainerSharingProcedures,
  capabilities: protectedProcedure
    .input(Contract.pathInput)
    .query(({ ctx, input }) =>
      runDrive(Management.capabilities(ctx.access, input.path)),
    ),
  me: protectedProcedure.query(({ ctx }) =>
    runDrive(Management.me(ctx.drive, ctx.access)),
  ),
  people: protectedProcedure
    .input(Contract.pathInput)
    .query(({ ctx, input }) =>
      runDrive(Management.people(ctx.drive, ctx.access, input.path)),
    ),
  permissions: protectedProcedure
    .input(Contract.pathInput)
    .query(({ ctx, input }) =>
      runDrive(Management.permissions(ctx.drive, ctx.access, input.path)),
    ),
  grant: protectedProcedure
    .input(Contract.grantInput)
    .mutation(({ ctx, input }) =>
      Management.grant(ctx.drive, ctx.access.user.id, input).pipe(
        Effect.provide(creation),
        mapHomesExposure,
        runDrive,
      ),
    ),
  revoke: protectedProcedure
    .input(Contract.revokeInput)
    .mutation(({ ctx, input }) =>
      Management.revoke(ctx.drive, ctx.access, input.path, input.id).pipe(
        Effect.provide(events),
        runDrive,
      ),
    ),
  shared: protectedProcedure.query(({ ctx }) => ctx.access.grants),
  groups: protectedProcedure.query(({ ctx }) =>
    runDrive(Management.groups(ctx.drive, ctx.access)),
  ),
  saveGroup: protectedProcedure
    .input(Contract.saveGroupInput)
    .mutation(({ ctx, input }) =>
      Management.saveGroup(ctx.drive, ctx.access, input).pipe(
        Effect.provide(creation),
        runDrive,
      ),
    ),
  removeGroup: protectedProcedure
    .input(Contract.removeGroupInput)
    .mutation(({ ctx, input }) =>
      Management.removeGroup(ctx.drive, ctx.access, input.id).pipe(
        Effect.provide(events),
        runDrive,
      ),
    ),
});

export const trashRouter = router({
  list: protectedProcedure.query(({ ctx }) =>
    runDrive(
      TrashListing.listEffect(
        ctx.drive,
        ctx.access.isAdmin ? null : ctx.access.user.id,
      ),
    ),
  ),
  restore: protectedProcedure
    .input(Contract.trashItemInput)
    .mutation(({ ctx, input }) =>
      runDrive(restoreItemEffect(ctx.drive, ctx.access, input.id)),
    ),
  purge: protectedProcedure
    .input(Contract.trashItemInput)
    .mutation(({ ctx, input }) =>
      getOwnedTrashEffect(ctx.drive, ctx.access, input.id).pipe(
        Effect.andThen(purgeItemEffect(ctx.drive, ctx.access, input.id)),
        runDrive,
      ),
    ),
  empty: protectedProcedure
    .input(Contract.emptyTrashInput)
    .mutation(({ ctx, input }) =>
      runDrive(emptyTrashEffect(ctx.drive, ctx.access, input.ids)),
    ),
});
