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

describe("Arrivals.dropped", () => {
  it("shows each item as it lands in a folder shown", () => {
    const arrive = Arrivals.dropped("Docs", ["Photos", "Docs"]);
    arrive?.(["Docs/a.txt"]);
    expect(Arrivals.toShow(order("Docs/Budget.xlsx", "Docs/a.txt"))).toBe(1);
    Arrivals.shown();
  });

  it("shows the folder dropped on in the listing shown", () => {
    const arrive = Arrivals.dropped("Docs/Design", ["Docs"]);
    arrive?.(["Docs/Design/a.txt"]);
    expect(Arrivals.toShow(order("Docs/Budget.xlsx", "Docs/Design"))).toBe(1);
    Arrivals.shown();
    expect(Arrivals.has("Docs/Design")).toBe(true);
    expect(Arrivals.has("Docs/Design/a.txt")).toBe(false);
  });

  it("shows the drive's top folder dropped on, from the drive root", () => {
    const arrive = Arrivals.dropped("Design", [""]);
    arrive?.(["Design/a.txt"]);
    expect(Arrivals.toShow(order("Design"))).toBe(0);
    Arrivals.shown();
  });

  it("shows nothing for a folder not shown, such as one above on the breadcrumbs", () => {
    expect(Arrivals.dropped("Docs", ["Docs/Design/Sam"])).toBeUndefined();
  });
});
