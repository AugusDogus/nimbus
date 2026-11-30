import { Check, Layers, List, type LucideIcon } from "lucide-react";
import type { UserPreferences } from "@nimbus/api/context";
import { DrawerActionItem } from "@/components/drawer-action-item";
import { SettingResetButton } from "@/components/setting-reset-button";
import { DropdownLabel } from "@/components/ui/dropdown";
import { MenuItem } from "@/components/ui/menu-item";
import {
  ListGrouping,
  type GroupedList,
  type GroupingChoice,
} from "./list-grouping";

/**
 * A list's grouping in its Sort menu: what it groups by, what Default gives it now, the choice it
 * has made, and how to make another. Default follows Settings; the other two are the list's own.
 */
export type GroupBy = {
  /** What the list groups by, such as Day. */
  label: string;
  fallback: ReturnType<typeof ListGrouping.fallback>;
  choice: GroupingChoice;
  onChange: (choice: GroupingChoice) => void;
};

/** `list`'s grouping control under `prefs`, changing it through `update`. */
const control = (
  list: GroupedList,
  prefs: Pick<UserPreferences, "groupLists" | "listGrouping">,
  update: (partial: Partial<UserPreferences>) => void,
): GroupBy => ({
  label: ListGrouping.keyLabels[list],
  fallback: ListGrouping.fallback(prefs),
  choice: ListGrouping.choice(prefs, list),
  onChange: (choice) => update(ListGrouping.choose(prefs, list, choice)),
});

/** The three choices, Default naming what it gives the list now. */
const options = (
  group: GroupBy,
): { choice: GroupingChoice; label: string; icon: LucideIcon }[] => [
  {
    choice: "default",
    label: `Default (${group.fallback === "group" ? group.label : "None"})`,
    icon: group.fallback === "group" ? Layers : List,
  },
  { choice: "group", label: group.label, icon: Layers },
  { choice: "none", label: "None", icon: List },
];

/** The index of the chosen row, the first of the three being `first`. */
const checkedIndex = (group: GroupBy, first: number) =>
  first + options(group).findIndex((option) => option.choice === group.choice);

/** "Group by", with a reset while the list has a choice of its own. */
function Heading({
  group,
  id,
  resetClassName,
}: {
  group: GroupBy;
  id?: string;
  resetClassName?: string;
}) {
  return (
    <>
      <span id={id}>Group by</span>
      {group.choice !== "default" && (
        <SettingResetButton
          label="grouping"
          onReset={() => group.onChange("default")}
          className={resetClassName}
        />
      )}
    </>
  );
}

/**
 * The Group by rows of a dropdown menu, numbered from `first` (see `checkedIndex`). In a split
 * pane's menu (`pane`) they match its other rows: no icons, and the menu stays open.
 */
function MenuSection({
  group,
  first,
  pane = false,
}: {
  group: GroupBy;
  first: number;
  pane?: boolean;
}) {
  return (
    <>
      <DropdownLabel className="flex items-center gap-1">
        <Heading group={group} />
      </DropdownLabel>
      {options(group).map((option, offset) => (
        <MenuItem
          key={option.choice}
          index={first + offset}
          icon={pane ? undefined : option.icon}
          label={option.label}
          checked={option.choice === group.choice}
          // As a choice of order closes the menu.
          closeOnClick={!pane}
          onSelect={() => group.onChange(option.choice)}
        />
      ))}
    </>
  );
}

/** The Group by rows of the sort and filter drawer, which stays open on a choice. */
function DrawerSection({ group }: { group: GroupBy }) {
  return (
    <>
      <div className="flex h-9 items-center gap-1 px-3 text-xs font-medium text-muted-foreground">
        <Heading
          group={group}
          id="group-drawer-label"
          resetClassName="size-8 [&_svg]:size-3.5"
        />
      </div>
      <div
        role="group"
        aria-labelledby="group-drawer-label"
        className="flex flex-col gap-1"
      >
        {options(group).map((option) => (
          <DrawerActionItem
            key={option.choice}
            aria-pressed={option.choice === group.choice}
            onClick={() => group.onChange(option.choice)}
          >
            <option.icon className="size-5 text-muted-foreground" />
            <span className="flex-1 text-left">{option.label}</span>
            {option.choice === group.choice && (
              <Check aria-hidden className="size-4 text-primary" />
            )}
          </DrawerActionItem>
        ))}
      </div>
    </>
  );
}

export const GroupBy = {
  control,
  options,
  checkedIndex,
  MenuSection,
  DrawerSection,
} as const;
