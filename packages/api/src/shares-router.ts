import { TRPCError } from "@trpc/server";
import { getAccess, type Access } from "./access";
import { mutateFiles } from "./file-mutations";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { shareModeSchema, type DriveStore, type Share } from "./drive-store";
import { requireExisting, safePath } from "./file-operations";
import { protectedProcedure, router } from "./index";
import { auditUser, recordAudit } from "./audit";
import { ActivityActor, FileActivityQueue } from "./file-activity";
import {
  acknowledgementSchema,
  HomeContainerSharing,
} from "./home-container-sharing";

const passwordSchema = z.string().min(8).max(128);
const settingsSchema = z.object({
  expiresAt: z.number().int().nullable(),
  maxDownloads: z.number().int().min(1).max(1_000_000).nullable(),
  mode: shareModeSchema,
});
// New links default to unlimited downloads; edits always state every setting.
const createSettingsSchema = settingsSchema.extend({
  maxDownloads: settingsSchema.shape.maxDownloads.default(null),
  mode: shareModeSchema.default("download"),
});

function requireFutureExpiry(expiresAt: number | null) {
  if (expiresAt !== null && expiresAt <= Date.now())
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose an expiry date in the future.",
    });
}

/** Who made a link, as its item's share dialog names them. */
type LinkCreator = { kind: "you" } | { kind: "person"; name: string };

const publicShare = ({ passwordHash, ...share }: Share) => ({
  ...share,
  passwordProtected: passwordHash !== null,
});

/**
 * Whether `access` may change `share`: its creator's own, or any link to an item the account
 * manages the sharing of (Admin on it). Editing also needs Admin, even for the creator;
 * turning a link off never does.
 */
const mayManage = (share: Share, access: Access) =>
  share.createdBy === access.user.id || access.can(share.path, "admin");

/**
 * Run `operation` on the link with `id` while its item is held, so it cannot move, and with the
 * account's access and the link read again once held: a move or permission change made after
 * the request was authorized cannot leave a stale decision behind. Null if the link is gone or
 * the account may not manage it. Writes it makes stay conditioned on the link's checked path.
 */
async function withManageableShare<T>(
  drive: DriveStore,
  userId: string,
  id: string,
  operation: (share: Share, access: Access) => Promise<T>,
): Promise<T | null> {
  const first = await drive.shareById(id);
  if (!first) return null;
  const held = first.path;
  return mutateFiles(
    [],
    { userId },
    async () => {
      const share = await drive.shareById(id);
      if (!share) return null;
      if (share.path !== held)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This link's item moved while you changed the link. Nothing was changed. Refresh and try again.",
        });
      const access = await getAccess(drive, userId);
      return mayManage(share, access) ? operation(share, access) : null;
    },
    // Hold the item so it cannot move while the link is checked and changed.
    { within: [held] },
  );
}

export const sharesRouter = router({
  list: protectedProcedure.query(async ({ ctx }) =>
    (await ctx.drive.listShares(ctx.access.user.id)).map(publicShare),
  ),
  /**
   * Every public link to one item, whoever made it, for someone who manages its sharing: Admin
   * on the item lets them copy, edit and turn off each one, as it lets them make their own.
   */
  forItem: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const target = await safePath(input.path);
      ctx.access.require(target.relative, "admin");
      const [{ links }, users] = await Promise.all([
        ctx.drive.sharingAt([target.relative]),
        ctx.drive.listUsers(),
      ]);
      const creator = (id: string): LinkCreator => {
        if (id === ctx.access.user.id) return { kind: "you" };
        const found = users.find((entry) => entry.id === id);
        // Links go with their creator's account, so one is always found.
        return {
          kind: "person",
          name: found ? found.name.trim() || found.email : "Another account",
        };
      };
      return links.map((link) => ({
        ...publicShare(link),
        creator: creator(link.createdBy),
      }));
    }),
  create: protectedProcedure
    .input(
      createSettingsSchema.extend({
        path: z.string(),
        password: passwordSchema.optional(),
        acknowledgeAllHomeFolders: acknowledgementSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const target = await safePath(input.path);
      ctx.access.require(target.relative, "admin");
      requireFutureExpiry(input.expiresAt);
      const passwordHash = input.password
        ? await Bun.password.hash(input.password)
        : null;
      return mutateFiles(
        [],
        { userId: ctx.access.user.id },
        async () => {
          const access = await getAccess(ctx.drive, ctx.access.user.id);
          access.require(target.relative, "admin");
          await requireExisting(target.relative);
          const token = randomBytes(32).toString("base64url");
          const id = randomUUID();
          await HomeContainerSharing.share(
            ctx.drive,
            target.relative,
            "link",
            input.acknowledgeAllHomeFolders,
            () =>
              ctx.drive.createShare({
                id,
                token,
                path: target.relative,
                createdBy: access.user.id,
                createdAt: Date.now(),
                expiresAt: input.expiresAt,
                passwordHash,
                downloadCount: 0,
                maxDownloads: input.maxDownloads,
                mode: input.mode,
              }),
          );
          FileActivityQueue.record(
            target.relative,
            ActivityActor.of(access.user),
            { action: "link_created", mode: input.mode },
          );
          recordAudit({
            action: "share.created",
            actor: auditUser(access.user),
            target: { type: "share", id, label: target.relative },
            details: {
              passwordProtected: passwordHash !== null,
              expiresAt: input.expiresAt,
            },
          });
          return { token };
        },
        // Hold the item so it cannot move or go to trash while its sharing record is created.
        { within: [target.relative] },
      );
    }),
  update: protectedProcedure
    .input(
      settingsSchema.extend({
        id: z.uuid(),
        password: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("keep") }),
          z.object({ kind: z.literal("set"), value: passwordSchema }),
          z.object({ kind: z.literal("remove") }),
        ]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      requireFutureExpiry(input.expiresAt);
      // A new password changes the unlock signature, so earlier unlocks end.
      const password =
        input.password.kind === "keep"
          ? input.password
          : {
              kind: "replace" as const,
              hash:
                input.password.kind === "set"
                  ? await Bun.password.hash(input.password.value)
                  : null,
            };
      const result = await withManageableShare(
        ctx.drive,
        ctx.access.user.id,
        input.id,
        async (share, access) => {
          access.require(share.path, "admin");
          const updated = await ctx.drive.updateShare(share, {
            expiresAt: input.expiresAt,
            maxDownloads: input.maxDownloads,
            mode: input.mode,
            password,
          });
          if (!updated)
            throw new TRPCError({
              code: "NOT_FOUND",
              message:
                "This link was revoked while you edited it. Its settings were not saved.",
            });
          FileActivityQueue.record(
            updated.path,
            ActivityActor.of(access.user),
            {
              action: "link_updated",
              mode: updated.mode,
            },
          );
          recordAudit({
            action: "share.updated",
            actor: auditUser(access.user),
            target: { type: "share", id: updated.id, label: updated.path },
            details: {
              password: input.password.kind,
              expiresAt: updated.expiresAt,
              maxDownloads: updated.maxDownloads,
              mode: updated.mode,
            },
          });
          return publicShare(updated);
        },
      );
      if (!result)
        throw new TRPCError({
          code: "NOT_FOUND",
          message:
            "This link was revoked, or you do not manage sharing of its item. Its settings were not changed. Refresh the list.",
        });
      return result;
    }),
  revoke: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await withManageableShare(
        ctx.drive,
        ctx.access.user.id,
        input.id,
        async (share, access) => {
          await ctx.drive.revokeShare(share);
          FileActivityQueue.record(share.path, ActivityActor.of(access.user), {
            action: "link_removed",
            mode: share.mode,
          });
          recordAudit({
            action: "share.revoked",
            actor: auditUser(access.user),
            target: { type: "share", id: share.id, label: share.path },
          });
        },
      );
    }),
});
