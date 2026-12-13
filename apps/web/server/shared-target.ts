import { TRPCError } from "@trpc/server";
import type { Access } from "@nimbus/api/access";
import type { Share } from "@nimbus/api/drive-store";
import * as Effect from "effect/Effect";
import { runDrive } from "@nimbus/api/drive-runtime";
import { resolveChild, resolveArchive } from "./implementation/shared-target";
import { isWithinPath } from "@nimbus/api/safe-path";

function scopedAccess(share: Share, access: Access): Access {
  // Built field by field: a link grants reading inside its path and nothing of its creator's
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
      isWithinPath(share.path, requested) &&
      access.can(requested, "read"),
    canBrowse: (requested) =>
      isWithinPath(share.path, requested) && access.can(requested, "read"),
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
  access: Access,
  child: string,
) =>
  resolveChild(share, child).pipe(
    Effect.map((target) => ({ target, access: scopedAccess(share, access) })),
  );

export const sharedTarget = (share: Share, access: Access, child: string) =>
  runDrive(sharedTargetEffect(share, access, child));

export const archiveAccessEffect = (
  share: Share,
  access: Access,
  unlocked: boolean,
  child: string,
) =>
  resolveArchive(share, unlocked, child).pipe(
    Effect.map(() => scopedAccess(share, access)),
  );

export const archiveAccess = (
  share: Share,
  access: Access,
  unlocked: boolean,
  child: string,
) => runDrive(archiveAccessEffect(share, access, unlocked, child));
