import { describe, expect, it } from "bun:test";
import { Arrivals } from "./arrivals";

const order = (...paths: string[]) => paths.map((path) => ({ path }));

describe("Arrivals.batch", () => {
  it("scrolls to the first of a batch in the listing's order, once", () => {
    const arrive = Arrivals.batch();
    arrive(["Docs/b.txt"]);
    arrive(["Docs/a.txt"]);
    const listing = order("Docs/a.txt", "Docs/b.txt", "Docs/c.txt");
    expect(Arrivals.toShow(listing)).toBe(0);
    Arrivals.shown();
    expect(Arrivals.toShow(listing)).toBe(-1);
    arrive(["Docs/c.txt"]);
    expect(Arrivals.toShow(listing)).toBe(-1);
    expect(Arrivals.has("Docs/c.txt")).toBe(true);
  });

  it("waits for a listing that shows the batch", () => {
    const arrive = Arrivals.batch();
    arrive(["Photos"]);
    expect(Arrivals.toShow(order("Budget.xlsx"))).toBe(-1);
    expect(Arrivals.toShow(order("Budget.xlsx", "Photos"))).toBe(1);
    Arrivals.shown();
  });

  it("highlights what it scrolls to once it is scrolled to", () => {
    const arrive = Arrivals.batch();
    arrive(["Design"]);
    expect(Arrivals.has("Design")).toBe(false);
    Arrivals.shown();
    expect(Arrivals.has("Design")).toBe(true);
  });

  it("scrolls nowhere once the person scrolls first, and still highlights", () => {
    const arrive = Arrivals.batch();
    arrive(["Notes"]);
    Arrivals.personScrolled();
    expect(Arrivals.toShow(order("Notes"))).toBe(-1);
    expect(Arrivals.has("Notes")).toBe(true);
    arrive(["Notes 2"]);
    expect(Arrivals.toShow(order("Notes", "Notes 2"))).toBe(-1);
  });

  it("scrolls to the latest batch", () => {
    const old = Arrivals.batch();
    old(["Old"]);
    Arrivals.batch()(["New"]);
    old(["Old 2"]);
    expect(Arrivals.toShow(order("Old", "Old 2", "New"))).toBe(2);
    Arrivals.shown();
  });

  it("tells subscribers when there is something to show", () => {
    let calls = 0;
    const stop = Arrivals.subscribe(() => calls++);
    Arrivals.batch()(["Sam"]);
    Arrivals.shown();
    stop();
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});
