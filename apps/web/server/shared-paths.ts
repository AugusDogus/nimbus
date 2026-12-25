import type { Share } from "@nimbus/api/drive-store";
import { DriveRoot } from "@nimbus/api/drive-root";
import { numberedName } from "@nimbus/api/numbered-name";

/** Names given to each link's targets, kept while the targets are, as a listing asks per entry. */
const named = new WeakMap<readonly string[], ReadonlyMap<string, string>>();

/**
 * How a visitor's paths name what a public link opens. A link to one item, as every link was
 * before links had several, keeps its paths relative to that item, "" being the item itself. A
 * link to several items lists them at "": a path starts with the name of one of them, and the
 * rest is inside it. Which applies follows the targets the link still stores, not those it can
 * open now, so a visitor's paths keep their meaning while its creator cannot open one item.
 * Taking an item out for good, as trashing it does, may change them.
 */
export const SharedPaths = {
  /** Whether `share` lists its items at its top, as a link made for several items does. */
  lists: (share: Pick<Share, "targets">) => share.targets.length > 1,
  /**
   * The name a visitor sees each item of a link to several under, by path. Items that share a
   * name, in any letter case, are numbered in path order like a download of them: "report.pdf",
   * then "report (2).pdf". Names follow every item the link stores, not only those it can open
   * now, so one its creator cannot open does not rename the others, while taking one out for
   * good may renumber them. The number goes before the last dot of any
   * name, as names are given without reading the disk.
   */
  names(targets: readonly string[]): ReadonlyMap<string, string> {
    const cached = named.get(targets);
    if (cached) return cached;
    const used = new Set<string>();
    const names = new Map<string, string>();
    for (const target of [...targets].sort()) {
      const base = DriveRoot.nameOf(target);
      let name = base;
      for (let index = 2; used.has(name.toLowerCase()); index++)
        name = numberedName(base, index, true);
      used.add(name.toLowerCase());
      names.set(target, name);
    }
    named.set(targets, names);
    return names;
  },
  /** Which of `open`, items of `share`, a visitor names `name`. */
  named(
    share: Pick<Share, "targets">,
    open: readonly string[],
    name: string,
  ): string | undefined {
    const names = SharedPaths.names(share.targets);
    return open.find((target) => names.get(target) === name);
  },
  /** The visitor's path of `relative`, inside `target` of `share`. */
  visible(share: Pick<Share, "targets">, target: string, relative: string) {
    const inside = target
      ? relative.slice(target.length).replace(/^\//, "")
      : relative;
    if (!SharedPaths.lists(share)) return inside;
    const name =
      SharedPaths.names(share.targets).get(target) ?? DriveRoot.nameOf(target);
    return [name, inside].filter(Boolean).join("/");
  },
} as const;
