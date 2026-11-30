import type {
  GroupedList,
  ListGrouping as Grouping,
  UserPreferences,
} from "@nimbus/api/context";

export type { GroupedList };

/** Whether a list shows its items in groups, by the list's own key, or as one run. */
export type ListGrouping = Grouping;

/**
 * What a list's Sort menu offers: the account's default for every list (`default`), or the
 * list's own grouping, which the default no longer changes.
 */
export type GroupingChoice = "default" | ListGrouping;

type Choices = UserPreferences["listGrouping"];

const lists: readonly GroupedList[] = ["files", "recent", "shared", "starred"];

/** What each list groups by, as its Sort menu names it. */
const keyLabels: Record<GroupedList, string> = {
  files: "Type",
  recent: "Day",
  shared: "Owner",
  starred: "Folder",
};

/** What the default gives a list without a choice of its own. */
const fallback = (prefs: Pick<UserPreferences, "groupLists">): ListGrouping =>
  prefs.groupLists ? "group" : "none";

/**
 * How `list` shows its items under `prefs`: its own choice, else the default. Exported on its
 * own too, for code every page loads (see `parseListGrouping`).
 */
export const resolveListGrouping = (
  prefs: Pick<UserPreferences, "groupLists" | "listGrouping">,
  list: GroupedList,
): ListGrouping => prefs.listGrouping[list] ?? fallback(prefs);

/** The choice `list` has made, as its Sort menu shows it. */
const choice = (
  prefs: Pick<UserPreferences, "listGrouping">,
  list: GroupedList,
): GroupingChoice => prefs.listGrouping[list] ?? "default";

/** The preferences that give `list` the grouping `next`, leaving every other list's as it is. */
const choose = (
  prefs: Pick<UserPreferences, "listGrouping">,
  list: GroupedList,
  next: GroupingChoice,
): Pick<UserPreferences, "listGrouping"> => {
  const listGrouping: Choices = { ...prefs.listGrouping };
  if (next === "default") delete listGrouping[list];
  else listGrouping[list] = next;
  return { listGrouping };
};

/** The lists with a grouping of their own, in the sidebar's order. */
const ownChoices = (prefs: Pick<UserPreferences, "listGrouping">) =>
  lists.filter((list) => prefs.listGrouping[list] !== undefined);

const isGrouping = (value: unknown): value is ListGrouping =>
  value === "group" || value === "none";

/**
 * Each list's own grouping from stored or inlined JSON, or null when it has another shape. Only
 * the known lists are kept. Exported on its own too, so the code every page loads to read its
 * inlined preferences takes no more of this module.
 */
export const parseListGrouping = (value: unknown): Choices | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const choices: Choices = {};
  for (const [key, grouping] of Object.entries(value)) {
    const list = lists.find((known) => known === key);
    if (!list || !isGrouping(grouping)) return null;
    choices[list] = grouping;
  }
  return choices;
};

export const ListGrouping = {
  lists,
  keyLabels,
  fallback,
  resolve: resolveListGrouping,
  choice,
  choose,
  ownChoices,
  parseChoices: parseListGrouping,
} as const;
