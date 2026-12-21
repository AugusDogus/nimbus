import type { Access } from "./access";
import type { Share } from "./drive-store";

/**
 * How much of a public link someone manages. Only who manages sharing of every item it opens may
 * see its address and items, copy it, change it or turn it off. Who manages only some may remove
 * those from it, and sees how many items it opens.
 */
export type LinkAuthority =
  | { kind: "all" }
  /** `managed` lists the items they manage, in path order; it may be empty. */
  | { kind: "some"; managed: string[] };

export const LinkAuthority = {
  /** What `access` manages of `share`. */
  of(
    access: Pick<Access, "can">,
    share: Pick<Share, "targets">,
  ): LinkAuthority {
    const managed = share.targets.filter((target) =>
      access.can(target, "admin"),
    );
    return managed.length === share.targets.length
      ? { kind: "all" }
      : { kind: "some", managed };
  },
} as const;
