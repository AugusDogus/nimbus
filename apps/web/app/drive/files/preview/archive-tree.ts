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

/** A node shown in the list: what it is and how deep it sits. */
export type ArchiveRow = { node: ArchiveNode; depth: number };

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
    const index = siblings.findIndex(
      (sibling) => sibling.name === node.name && sibling.type !== "dir",
    );
    if (index >= 0) siblings[index] = node;
    else siblings.push(node);
  }
  return sort(root);
}

/** The rows shown: every node whose folders are all open. */
function rows(
  nodes: readonly ArchiveNode[],
  open: ReadonlySet<string>,
  depth = 0,
): ArchiveRow[] {
  return nodes.flatMap((node) => [
    { node, depth },
    ...(node.type === "dir" && open.has(node.path)
      ? rows(node.children, open, depth + 1)
      : []),
  ]);
}

/** Folders open at first: a lone top folder, which most archives wrap everything in. */
function initiallyOpen(nodes: readonly ArchiveNode[]) {
  const [only] = nodes;
  return new Set(nodes.length === 1 && only?.type === "dir" ? [only.path] : []);
}

export const ArchiveTree = { build, rows, initiallyOpen } as const;
