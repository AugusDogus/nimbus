import { describe, expect, test } from "bun:test";
import { TrashOrder } from "../trash/trash-order";
import { ListOrder } from "./list-order";
import { SortChoice } from "./sort-choice";
import { SortOption } from "./sort-option";

const labels = (keys: ReturnType<typeof SortChoice.keys>) =>
  keys.map((key) => key.label);

describe("SortChoice", () => {
  test("each list offers each key once, in its own order", () => {
    expect(labels(SortChoice.keys(SortOption.choices))).toEqual([
      "Name",
      "Modified",
      "Size",
      "Type",
    ]);
    expect(labels(SortChoice.keys(ListOrder.forPage.recent))).toEqual([
      "Opened",
      "Name",
      "Modified",
      "Size",
      "Type",
      "Location",
    ]);
    expect(labels(SortChoice.keys(ListOrder.forPage.search))).toEqual([
      "Relevance",
      "Name",
      "Modified",
      "Size",
      "Location",
    ]);
    expect(labels(SortChoice.keys(TrashOrder.all))).toEqual([
      "Deleted",
      "Expires",
      "Name",
    ]);
  });

  test("choosing a key gives its natural order, as the menus listed it first", () => {
    const first = (choices: readonly SortChoice[], key: string) =>
      SortChoice.keys(choices).find((each) => each.label === key)?.first.value;
    expect(first(SortOption.choices, "Name")).toBe("name-asc");
    expect(first(SortOption.choices, "Modified")).toBe("modified-desc");
    expect(first(SortOption.choices, "Size")).toBe("size-desc");
    expect(first(ListOrder.forPage.recent, "Opened")).toBe("recent");
    expect(first(ListOrder.forPage.recent, "Location")).toBe("location-asc");
  });

  test("the orders offered are the chosen key's, named for it", () => {
    const orders = (choices: readonly SortChoice[], value: string) =>
      SortChoice.orders(choices, value).map((choice) => [
        choice.value,
        choice.order,
      ]);
    expect(orders(SortOption.choices, "modified-asc")).toEqual([
      ["modified-desc", "Newest"],
      ["modified-asc", "Oldest"],
    ]);
    expect(orders(SortOption.choices, "size-desc")).toEqual([
      ["size-desc", "Largest"],
      ["size-asc", "Smallest"],
    ]);
    expect(orders(ListOrder.forPage.recent, "recent-oldest")).toEqual([
      ["recent", "Most recent"],
      ["recent-oldest", "Least recent"],
    ]);
    expect(orders(ListOrder.forPage.starred, "location-desc")).toEqual([
      ["location-asc", "A to Z"],
      ["location-desc", "Z to A"],
    ]);
    // A key with one order has nothing to turn round.
    expect(orders(ListOrder.forPage.search, "relevance")).toHaveLength(1);
    expect(orders(TrashOrder.all, "expires-asc")).toHaveLength(1);
  });

  test("an unknown value stands for the list's first order", () => {
    expect(SortChoice.selected(SortOption.choices, "nonsense")?.value).toBe(
      "name-asc",
    );
    expect(
      SortChoice.orders(SortOption.choices, "nonsense").map(
        (choice) => choice.value,
      ),
    ).toEqual(["name-asc", "name-desc"]);
  });

  test("every choice's value keeps the order it stored before", () => {
    expect(SortOption.choices.map((choice) => choice.value)).toEqual([
      "name-asc",
      "name-desc",
      "modified-desc",
      "modified-asc",
      "size-desc",
      "size-asc",
      "type-asc",
      "type-desc",
    ]);
    expect(ListOrder.forPage.recent.map((order) => order.value)).toEqual([
      "recent",
      "recent-oldest",
      ...SortOption.choices.map((choice) => choice.value),
      "location-asc",
      "location-desc",
    ]);
  });
});
