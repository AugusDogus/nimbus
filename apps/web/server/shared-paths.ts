import type { Share } from "@nimbus/api/drive-store";
import { DriveRoot } from "@nimbus/api/drive-root";

/**
 * How a visitor's paths name what a public link opens. A link to one item, as every link was
 * before links had several, keeps its paths relative to that item, "" being the item itself. A
 * link to several items lists them at "": a path starts with the name of one of them, and the
 * rest is inside it. Which applies follows the targets the link was made with, not those it can
 * still open, so a visitor's paths keep their meaning when one item stops opening.
 */
export const SharedPaths = {
  /** Whether `share` lists its items at its top, as a link made for several items does. */
  lists: (share: Pick<Share, "targets">) => share.targets.length > 1,
  /** The name a visitor sees an item of a link to several under. */
  nameOf: (target: string) => DriveRoot.nameOf(target),
  /**
   * The targets of a link to several items as a visitor lists them, each under its name. Items
   * moved to share a name are listed once, as the first of them by path, so a visitor's path
   * names one item.
   */
  listed(targets: readonly string[]): string[] {
    const names = new Set<string>();
    return targets.filter((target) => {
      const name = SharedPaths.nameOf(target);
      if (names.has(name)) return false;
      names.add(name);
      return true;
    });
  },
  /** The visitor's path of `relative`, inside `target` of `share`. */
  visible(share: Pick<Share, "targets">, target: string, relative: string) {
    const inside = target
      ? relative.slice(target.length).replace(/^\//, "")
      : relative;
    if (!SharedPaths.lists(share)) return inside;
    return [SharedPaths.nameOf(target), inside].filter(Boolean).join("/");
  },
} as const;
