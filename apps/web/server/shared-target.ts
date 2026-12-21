import { TRPCError } from "@trpc/server";
import type { Access } from "@nimbus/api/access";
import type { Share } from "@nimbus/api/drive-store";
import { LinkTargets } from "@nimbus/api/link-targets";
import * as Effect from "effect/Effect";
import { runDrive } from "@nimbus/api/drive-runtime";
import { resolveChild, resolveArchive } from "./implementation/shared-target";

/**
 * What a visitor reads through a link: inside one of `open`, the targets its creator can still
 * share, and only what the creator can read there now.
 */
function scopedAccess(open: LinkTargets, access: Access): Access {
  const within = (requested: string) =>
    LinkTargets.covering(open, requested) !== undefined;
  // Built field by field: a link grants reading inside its targets and nothing of its creator's
  // other rights, such as administration or grants elsewhere.
  return {
    user: access.user,
    grants: [],
    isAdmin: false,
    requireAdmin() {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "A public link cannot manage users and groups.",
      });
    },
    can: (requested, permission) =>
      permission === "read" &&
      within(requested) &&
      access.can(requested, "read"),
    canBrowse: (requested) =>
      within(requested) && access.can(requested, "read"),
    require(requested, permission) {
      if (!this.can(requested, permission))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This link does not grant access to that item.",
        });
    },
  };
}

export const sharedTargetEffect = (
  share: Share,
  open: LinkTargets,
  access: Access,
  child: string,
) =>
  resolveChild(share, open, child).pipe(
    Effect.map((place) => ({ place, access: scopedAccess(open, access) })),
  );

export const sharedTarget = (
  share: Share,
  open: LinkTargets,
  access: Access,
  child: string,
) => runDrive(sharedTargetEffect(share, open, access, child));

export const archiveAccessEffect = (
  share: Share,
  open: LinkTargets,
  access: Access,
  unlocked: boolean,
  child: string,
) =>
  resolveArchive(share, open, unlocked, child).pipe(
    Effect.map(() => scopedAccess(open, access)),
  );

export const archiveAccess = (
  share: Share,
  open: LinkTargets,
  access: Access,
  unlocked: boolean,
  child: string,
) => runDrive(archiveAccessEffect(share, open, access, unlocked, child));
