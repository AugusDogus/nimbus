import type { LucideIcon } from "lucide-react";
import {
  ArrowDownAZ,
  ArrowUpAZ,
  Calendar,
  FileText,
  Weight,
} from "lucide-react";
import type { UserPreferences } from "@nimbus/api/context";
import type { SortChoice } from "./sort-choice";

/** One way to order a listing, as the sort menus offer it: a key, one way (see `SortChoice`). */
export type SortOption = {
  field: UserPreferences["sortField"];
  direction: UserPreferences["sortDirection"];
  label: string;
  icon: LucideIcon;
  key: string;
  order: string;
};

/** Each key's natural order first, the one choosing the key gives. */
const all: readonly SortOption[] = [
  {
    field: "name",
    direction: "asc",
    label: "Name (A to Z)",
    icon: ArrowDownAZ,
    key: "Name",
    order: "A to Z",
  },
  {
    field: "name",
    direction: "desc",
    label: "Name (Z to A)",
    icon: ArrowUpAZ,
    key: "Name",
    order: "Z to A",
  },
  {
    field: "modified",
    direction: "desc",
    label: "Modified (Newest)",
    icon: Calendar,
    key: "Modified",
    order: "Newest",
  },
  {
    field: "modified",
    direction: "asc",
    label: "Modified (Oldest)",
    icon: Calendar,
    key: "Modified",
    order: "Oldest",
  },
  {
    field: "size",
    direction: "desc",
    label: "Size (Largest)",
    icon: Weight,
    key: "Size",
    order: "Largest",
  },
  {
    field: "size",
    direction: "asc",
    label: "Size (Smallest)",
    icon: Weight,
    key: "Size",
    order: "Smallest",
  },
  {
    field: "type",
    direction: "asc",
    label: "Type (A to Z)",
    icon: FileText,
    key: "Type",
    order: "A to Z",
  },
  {
    field: "type",
    direction: "desc",
    label: "Type (Z to A)",
    icon: FileText,
    key: "Type",
    order: "Z to A",
  },
];

/** The menus' value for an order, such as `name-asc`. */
const value = (option: Pick<SortOption, "field" | "direction">) =>
  `${option.field}-${option.direction}`;

/** The option a menu value names, if any. */
const find = (selected: string) =>
  all.find((option) => value(option) === selected);

/** The options as a sort control offers them. */
const choices: readonly SortChoice[] = all.map((option) => ({
  value: value(option),
  label: option.label,
  icon: option.icon,
  key: option.key,
  order: option.order,
  direction: option.direction,
}));

export const SortOption = { all, value, find, choices } as const;
