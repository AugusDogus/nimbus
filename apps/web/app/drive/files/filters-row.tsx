import {
  Check,
  ChevronDown,
  Grid2X2,
  List,
  SlidersHorizontal,
} from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { DrawerActionItem } from "@/components/drawer-action-item";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import {
  DropdownContent,
  DropdownLabel,
  DropdownMenu,
  DropdownSeparator,
  DropdownTrigger,
} from "@/components/ui/dropdown";
import { MenuItem } from "@/components/ui/menu-item";
import { triggerVariants } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip } from "@/components/ui/tooltip";

import type { UserPreferences } from "@nimbus/api/context";
import { GroupBy } from "./group-by";
import { SortChoice } from "./sort-choice";
import { SortOption } from "./sort-option";
import { SplitRoom } from "./split-room";
import { cn } from "@/lib/utils";
import { useShape } from "@/lib/shape-context";
import { useSize } from "@/lib/size-context";

/** The views a listing offers, in the sort and filter drawer. */
const views = [
  { value: "list", label: "List view", icon: List },
  { value: "grid", label: "Grid view", icon: Grid2X2 },
] as const;

/** A listing's sort and view controls: a folder's, or a page gathering items from many. */
export type FiltersRowProps = {
  /** The orders the listing offers, the chosen one's value, and how to choose another. */
  sort: {
    choices: readonly SortChoice[];
    value: string;
    onChange: (value: string) => void;
  };
  /** List or grid, where the listing has cards to show; null where it lists rows only. */
  view: {
    current: UserPreferences["view"];
    onChange: (view: UserPreferences["view"]) => void;
  } | null;
  /** The listing's grouping, where it has groups; null where it never groups. */
  group: GroupBy | null;
};

/** A folder's controls, from the account's preferences. */
export function folderFilters(
  prefs: UserPreferences,
  updatePreferences: (partial: Partial<UserPreferences>) => void,
): FiltersRowProps {
  return {
    sort: {
      choices: SortOption.choices,
      value: SortOption.value({
        field: prefs.sortField,
        direction: prefs.sortDirection,
      }),
      onChange: (value) => {
        const option = SortOption.find(value);
        if (option)
          updatePreferences({
            sortField: option.field,
            sortDirection: option.direction,
          });
      },
    },
    view: {
      current: prefs.view,
      onChange: (view) => updatePreferences({ view }),
    },
    group: GroupBy.control("files", prefs, updatePreferences),
  };
}

export function FiltersRow({
  sort,
  view,
  group,
  inlineView = "always",
}: FiltersRowProps & {
  /**
   * Where the view's toggle shows in the row: at every width, or only where a window has room
   * for two panes (`SplitRoom`), as a folder alone, whose own Split takes its place on a phone;
   * there the sort and filter drawer offers the view instead.
   */
  inlineView?: "always" | "wide";
}) {
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);

  const selected = SortChoice.selected(sort.choices, sort.value);
  const orders = SortChoice.orders(sort.choices, sort.value);

  return (
    <div className="ml-auto flex shrink-0 items-center gap-2">
      {/* Mobile: single filter button that opens a Drawer */}
      <Button
        variant="ghost"
        size="compact"
        // reach: from 768 px the sort menu, which holds the grouping too
        className="touch-hit md:hidden"
        onClick={() => setFilterDrawerOpen(true)}
        aria-label="Sort and filter options"
      >
        <SlidersHorizontal className="size-4" />
      </Button>

      <Drawer
        showSwipeHandle
        open={filterDrawerOpen}
        onOpenChange={setFilterDrawerOpen}
      >
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Sort &amp; filter</DrawerTitle>
            <DrawerDescription className="sr-only">
              {[
                "Choose sort order",
                ...(group ? ["grouping"] : []),
                ...(view && inlineView === "wide" ? ["view"] : []),
              ].join(", ")}
            </DrawerDescription>
          </DrawerHeader>
          <div className="flex flex-col gap-1 px-4 pb-6">
            <p
              id="sort-drawer-label"
              className="px-3 pb-1 text-xs font-medium text-muted-foreground"
            >
              Sort by
            </p>
            <div
              role="group"
              aria-labelledby="sort-drawer-label"
              className="flex flex-col gap-1"
            >
              {SortChoice.keys(sort.choices).map((key) => (
                <DrawerClose
                  key={key.label}
                  render={
                    <DrawerActionItem
                      aria-pressed={key.label === selected?.key}
                      // The key's natural order; the chosen key again keeps its order.
                      onClick={() => {
                        if (key.label !== selected?.key)
                          sort.onChange(key.first.value);
                      }}
                    />
                  }
                >
                  <key.icon className="size-5 text-muted-foreground" />
                  <span className="flex-1 text-left">{key.label}</span>
                  {key.label === selected?.key && (
                    <Check aria-hidden className="size-4 text-primary" />
                  )}
                </DrawerClose>
              ))}
            </div>
            {orders.length > 1 && (
              <>
                <div className="my-2 h-px bg-border" />
                <p
                  id="order-drawer-label"
                  className="px-3 pb-1 text-xs font-medium text-muted-foreground"
                >
                  Order
                </p>
                <div
                  role="group"
                  aria-labelledby="order-drawer-label"
                  // Side by side, one row's height, so Group by stays in view on a phone.
                  className="grid grid-cols-2 gap-1"
                >
                  {orders.map((order) => {
                    const Arrow = SortChoice.arrow(order);
                    return (
                      <DrawerClose
                        key={order.value}
                        render={
                          <DrawerActionItem
                            aria-pressed={order.value === selected?.value}
                            onClick={() => sort.onChange(order.value)}
                          />
                        }
                      >
                        <Arrow className="size-5 text-muted-foreground" />
                        <span className="flex-1 text-left">{order.order}</span>
                        {order.value === selected?.value && (
                          <Check aria-hidden className="size-4 text-primary" />
                        )}
                      </DrawerClose>
                    );
                  })}
                </div>
              </>
            )}
            {group && (
              <>
                <div className="my-2 h-px bg-border" />
                <GroupBy.DrawerSection group={group} />
              </>
            )}
            {/* The view, where the row's toggle gives way on a phone (`inlineView`). */}
            {view && inlineView === "wide" && (
              <>
                <div className="my-2 h-px bg-border" />
                <p
                  id="view-drawer-label"
                  className="px-3 pb-1 text-xs font-medium text-muted-foreground"
                >
                  View
                </p>
                <div
                  role="group"
                  aria-labelledby="view-drawer-label"
                  className="flex flex-col gap-1"
                >
                  {views.map((option) => (
                    <DrawerClose
                      key={option.value}
                      render={
                        <DrawerActionItem
                          aria-pressed={option.value === view.current}
                          onClick={() => view.onChange(option.value)}
                        />
                      }
                    >
                      <option.icon className="size-5 text-muted-foreground" />
                      <span className="flex-1 text-left">{option.label}</span>
                      {option.value === view.current && (
                        <Check aria-hidden className="size-4 text-primary" />
                      )}
                    </DrawerClose>
                  ))}
                </div>
              </>
            )}
          </div>
        </DrawerContent>
      </Drawer>

      {/* Desktop: the sort menu, with the grouping below the orders */}
      {/* reach: below 768 px the sort and filter drawer */}
      <SortMenu sort={sort} group={group} />

      {/* The view, where the listing has one to choose: in the row at every width, or where it
          gives way to a folder's own Split on a phone (`inlineView`). */}
      {view && (
        <ToggleGroup
          aria-label="File view"
          data-shape="view"
          value={[view.current]}
          onValueChange={([value]) => {
            if (value === "grid" || value === "list") view.onChange(value);
          }}
          variant="default"
          size="sm"
          spacing={1}
          className={cn(
            "rounded-lg bg-muted/70 p-1",
            // reach: below the split's widest phone window the sort and filter drawer offers it.
            inlineView === "wide" && SplitRoom.sideBySideOnly,
          )}
        >
          <Tooltip content="List view">
            <ToggleGroupItem
              value="list"
              aria-label="List view"
              className="touch-hit size-8 rounded-md px-0 pointer-coarse:w-11 data-pressed:bg-card data-pressed:shadow-sm dark:data-pressed:bg-accent"
            >
              <List className="size-4" />
            </ToggleGroupItem>
          </Tooltip>
          <Tooltip content="Grid view">
            <ToggleGroupItem
              value="grid"
              aria-label="Grid view"
              className="touch-hit size-8 rounded-md px-0 pointer-coarse:w-11 data-pressed:bg-card data-pressed:shadow-sm dark:data-pressed:bg-accent"
            >
              <Grid2X2 className="size-4" />
            </ToggleGroupItem>
          </Tooltip>
        </ToggleGroup>
      )}
    </div>
  );
}

/**
 * The listing's keys, the chosen key's orders where it has more than one, and below them its
 * grouping where it has one, in one menu. A choice of any closes it, as a choice from a list does.
 */
function SortMenu({ sort, group }: Pick<FiltersRowProps, "sort" | "group">) {
  const shape = useShape();
  const size = useSize("compact");
  const selected = SortChoice.selected(sort.choices, sort.value);
  const keys = SortChoice.keys(sort.choices);
  const orders = SortChoice.orders(sort.choices, sort.value);
  // Rows are numbered in order; a number is skipped between kinds of choice, so their checked
  // backgrounds stay apart.
  const orderFirst = keys.length + 1;
  const groupFirst =
    orders.length > 1 ? orderFirst + orders.length + 1 : orderFirst;
  const checked = [
    keys.findIndex((key) => key.label === selected?.key),
    ...(orders.length > 1
      ? [
          orderFirst +
            orders.findIndex((order) => order.value === selected?.value),
        ]
      : []),
    ...(group ? [GroupBy.checkedIndex(group, groupFirst)] : []),
  ];
  const Icon = selected?.icon;
  return (
    <DropdownMenu size="compact">
      {/* The trigger renders inside a wrapper of its own, which takes the row's place. */}
      {/* reach: below 768 px the sort and filter drawer */}
      <div className="hidden md:flex">
        <DropdownTrigger
          aria-label="Sort files"
          data-shape="sort"
          className={cn(
            triggerVariants({ variant: "borderless" }),
            size.control,
            size.text,
            size.px,
            size.gap,
            shape.input,
            // In a narrow pane of a split view the order shows as its icon alone, leaving the
            // breadcrumb room; the page itself is no container, so this never applies there.
            "touch-hit w-auto min-w-[140px] @max-lg:min-w-0 @max-lg:[&>span>span]:sr-only",
          )}
        >
          <span className={cn("flex min-w-0 flex-1 items-center", size.gap)}>
            {Icon && (
              <Icon
                size={size.icon}
                strokeWidth={1.5}
                className="shrink-0 text-muted-foreground transition-[color,stroke-width] duration-80 group-hover:stroke-[2] group-hover:text-foreground"
              />
            )}
            <span className="-my-1 min-w-0 flex-1 truncate py-1 text-left [text-box:trim-both_cap_alphabetic]">
              {selected?.label}
            </span>
          </span>
          <ChevronDown
            aria-hidden
            size={size.icon}
            className="shrink-0 text-muted-foreground transition-colors duration-80 group-hover:text-foreground"
          />
        </DropdownTrigger>
      </div>
      <DropdownContent
        align="end"
        checkedIndices={checked}
        className="max-w-[var(--available-width)]"
      >
        <DropdownLabel>Sort by</DropdownLabel>
        {keys.map((key, index) => (
          <MenuItem
            key={key.label}
            index={index}
            icon={key.icon}
            label={key.label}
            checked={key.label === selected?.key}
            closeOnClick
            // The key's natural order; choosing the chosen key again keeps its order.
            onSelect={() => {
              if (key.label !== selected?.key) sort.onChange(key.first.value);
            }}
          />
        ))}
        {orders.length > 1 && (
          <>
            <DropdownSeparator />
            <DropdownLabel>Order</DropdownLabel>
            {orders.map((order, offset) => (
              <MenuItem
                key={order.value}
                index={orderFirst + offset}
                icon={SortChoice.arrow(order)}
                label={order.order}
                checked={order.value === selected?.value}
                closeOnClick
                onSelect={() => sort.onChange(order.value)}
              />
            ))}
          </>
        )}
        {group && (
          <>
            <DropdownSeparator />
            <GroupBy.MenuSection group={group} first={groupFirst} />
          </>
        )}
      </DropdownContent>
    </DropdownMenu>
  );
}
