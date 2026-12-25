import type { ArchiveItem } from "@/lib/file-inspection";

/** An archive's entries as folders holding entries, sorted folders first, then by name. */
export type ArchiveNode = {
  /** The last part of the entry's path. */
  name: string;
  /** The entry's whole path in the archive, which the server reads it out by. */
  path: string;
  type: "file" | "dir" | "link";
  size: number | null;
  mtime: number | null;
  children: ArchiveNode[];
};

const collator = new Intl.Collator(undefined, { numeric: true });

const sort = (nodes: ArchiveNode[]) => {
  nodes.sort(
    (a, b) =>
      Number(b.type === "dir") - Number(a.type === "dir") ||
      collator.compare(a.name, b.name),
  );
  for (const node of nodes) sort(node.children);
  return nodes;
};

/**
 * The tree of `items`. Archives may leave out the folders their files sit in, or list a
 * folder after its files; both get one folder node. A later entry of the same path replaces
 * an earlier one, as extracting the archive would.
 */
function build(items: readonly ArchiveItem[]): ArchiveNode[] {
  const root: ArchiveNode[] = [];
  const byPath = new Map<string, ArchiveNode>();
  /** Where each file is among its siblings, by path. */
  const fileAt = new Map<string, number>();
  const folder = (path: string): ArchiveNode[] => {
    if (path === "") return root;
    const existing = byPath.get(path);
    if (existing) return existing.children;
    const slash = path.lastIndexOf("/");
    const node: ArchiveNode = {
      name: path.slice(slash + 1),
      path,
      type: "dir",
      size: null,
      mtime: null,
      children: [],
    };
    byPath.set(path, node);
    folder(slash < 0 ? "" : path.slice(0, slash)).push(node);
    return node.children;
  };
  for (const item of items) {
    const path = item.name.split("/").filter(Boolean).join("/");
    if (path === "") continue;
    if (item.type === "dir") {
      folder(path);
      const node = byPath.get(path);
      if (node) node.mtime = item.mtime;
      continue;
    }
    const slash = path.lastIndexOf("/");
    const siblings = folder(slash < 0 ? "" : path.slice(0, slash));
    const node: ArchiveNode = {
      name: path.slice(slash + 1),
      path: item.name,
      type: item.type,
      size: item.size,
      mtime: item.mtime,
      children: [],
    };
    const index = fileAt.get(path);
    if (index === undefined) fileAt.set(path, siblings.push(node) - 1);
    else siblings[index] = node;
  }
  return sort(root);
}

/**
 * The folders entered at first, outermost first: a lone top folder, which most archives wrap
 * everything in, so the list opens on what it holds.
 */
function start(nodes: readonly ArchiveNode[]): ArchiveNode[] {
  const [only] = nodes;
  return nodes.length === 1 && only?.type === "dir" ? [only] : [];
}

/** What the innermost of the folders entered holds, or the archive's top level. */
const inside = (tree: ArchiveNode[], trail: readonly ArchiveNode[]) =>
  trail.at(-1)?.children ?? tree;

/** How many files the archive holds, and their size unpacked, of those whose size it records. */
function total(nodes: readonly ArchiveNode[]): {
  files: number;
  bytes: number;
} {
  let files = 0;
  let bytes = 0;
  const walk = (level: readonly ArchiveNode[]) => {
    for (const node of level) {
      if (node.type === "dir") walk(node.children);
      else {
        files += 1;
        bytes += node.size ?? 0;
      }
    }
  };
  walk(nodes);
  return { files, bytes };
}

export const ArchiveTree = { build, start, inside, total } as const;
