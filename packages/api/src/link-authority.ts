import type { Access } from "./access";
import type { Share } from "./drive-store";

/**
 * How much of a public link someone manages. Only who manages sharing of every item it opens,
 * including those in trash that would return to it, may see its address and items, copy it,
 * change it or turn it off. Who manages only some may remove those from it, and sees how many
 * others it opens.
 */
export type LinkAuthority =
  | { kind: "all" }
  /** `managed` lists the live items they manage, in path order; it may be empty. */
  | { kind: "some"; managed: string[] };

export const LinkAuthority = {
  /** What `access` manages of `share`, whose items in trash were at `trashed`. */
  of(
    access: Pick<Access, "can">,
    share: Pick<Share, "targets">,
    trashed: readonly string[],
  ): LinkAuthority {
    const managed = share.targets.filter((target) =>
      access.can(target, "admin"),
    );
    return managed.length === share.targets.length &&
      trashed.every((path) => access.can(path, "admin"))
      ? { kind: "all" }
      : { kind: "some", managed };
  },
  /** How many items `share` holds, live or in trash. */
  size: (share: Pick<Share, "targets">, trashed: readonly string[]) =>
    share.targets.length + trashed.length,
} as const;
