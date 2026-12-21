const items = (count: number) =>
  `${count} other ${count === 1 ? "item" : "items"}`;

/** How a public link to several items is named where one of them, or its first, stands for it. */
export const LinkReach = {
  /** " to this and 2 other items" for a link seen from one of its items; "" for one to it alone. */
  fromItem: (others: number) =>
    others === 0 ? "" : ` to this and ${items(others)}`,
  /** "report.pdf and 2 other items", naming a link by its first item. */
  named: (name: string, others: number) =>
    others === 0 ? name : `${name} and ${items(others)}`,
} as const;
