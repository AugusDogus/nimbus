import type { Share } from "@nimbus/api/drive-store";
import { recordAudit } from "@nimbus/api/audit";
import { LinkTargets } from "@nimbus/api/link-targets";
import { LinkPasswordAttempts } from "./link-password-attempts";
import { UnlockCookie, type UnlockStage } from "./unlock-cookie";

export { sharedTarget, sharedTargetEffect } from "./shared-target";

const unlockScope = (
  share: Share & { passwordHash: string },
  path = `/api/share/${share.token}`,
) => ({
  name: "nimbus-share",
  path,
  token: share.token,
  binding: share.passwordHash,
});

/**
 * The unlock cookies for a link: one for its endpoint and one for its page, which the server
 * renders with the same check, so a reload within the hour shows the files, not the form.
 */
export function shareCookies(share: Share & { passwordHash: string }) {
  return [
    UnlockCookie.issue(unlockScope(share)),
    UnlockCookie.issue(unlockScope(share, `/s/${share.token}`)),
  ];
}

export function isShareUnlocked(
  share: Share,
  request: Request,
  stage: UnlockStage = "arriving",
) {
  const { passwordHash } = share;
  return (
    passwordHash === null ||
    UnlockCookie.verify(unlockScope({ ...share, passwordHash }), request, stage)
  );
}

const sharePasswords = LinkPasswordAttempts.create("share");

export const SharePasswordAttempts = {
  begin(token: string, request: Request) {
    return sharePasswords.begin(token, request);
  },
  /** Audit a wrong password; the attempt was counted when it began. */
  failed(share: Share) {
    recordAudit({
      action: "share.password_failed",
      actor: { type: "anonymous" },
      target: {
        type: "share",
        id: share.id,
        label: LinkTargets.label(share.targets),
      },
    });
  },
} as const;
