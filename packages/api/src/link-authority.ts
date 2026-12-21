import type { Access } from "./access";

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
  /**
   * What `access` manages of a link holding `items`: its targets, or every member it stores, to
   * know exactly which rows a removal takes.
   */
  of(access: Pick<Access, "can">, items: readonly string[]): LinkAuthority {
    const managed = items.filter((item) => access.can(item, "admin"));
    return managed.length === items.length
      ? { kind: "all" }
      : { kind: "some", managed };
  },
} as const;
