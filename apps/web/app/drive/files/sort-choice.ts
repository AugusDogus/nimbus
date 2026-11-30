import type { LucideIcon } from "lucide-react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { UserPreferences } from "@nimbus/api/context";

/**
 * One order a listing's sort control offers: what it sorts by (`key`) one way (`order`). The
 * menus list each key once, then the chosen key's orders; the menu's button names the whole.
 */
export type SortChoice = {
  /** What an address or preference stores for it, such as `name-asc`. */
  value: string;
  /** The whole order, as the menu's button names it, such as "Name (A to Z)". */
  label: string;
  icon: LucideIcon;
  /** What it sorts by, as its Sort by row names it, such as "Name". */
  key: string;
  /** Which way, as its Order row names it, such as "A to Z". */
  order: string;
  /** Which way the order runs, for its row's arrow: "Newest" and "Most recent" run down. */
  direction: UserPreferences["sortDirection"];
};

/** A Sort by row: a key, its icon, and what choosing it gives (its first order, the key's natural one). */
export type SortKey = { label: string; icon: LucideIcon; first: SortChoice };

/** The chosen order among `choices`, or their first. */
const selected = (
  choices: readonly SortChoice[],
  value: string,
): SortChoice | undefined =>
  choices.find((choice) => choice.value === value) ?? choices[0];

/** Each key `choices` offer, once, in the order they first come. */
const keys = (choices: readonly SortChoice[]): SortKey[] => {
  const byKey = new Map<string, SortKey>();
  for (const choice of choices)
    if (!byKey.has(choice.key))
      byKey.set(choice.key, {
        label: choice.key,
        icon: choice.icon,
        first: choice,
      });
  return [...byKey.values()];
};

/** The orders of the chosen key, in the order `choices` give them. */
const orders = (
  choices: readonly SortChoice[],
  value: string,
): SortChoice[] => {
  const key = selected(choices, value)?.key;
  return choices.filter((choice) => choice.key === key);
};

/** An Order row's icon: down for an order that runs down, as a column title's arrow shows it. */
const arrow = (choice: SortChoice): LucideIcon =>
  choice.direction === "desc" ? ArrowDown : ArrowUp;

export const SortChoice = { selected, keys, orders, arrow } as const;
