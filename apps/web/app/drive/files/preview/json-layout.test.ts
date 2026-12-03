import { describe, expect, it } from "bun:test";
import { JSON_LAYOUT_LIMITS, layoutJson } from "./json-layout";

describe("layoutJson", () => {
  it("lays out compact JSON as JSON.stringify does", () => {
    const value = {
      version: 3,
      sources: ["a.ts", 'b "quoted" \\ name.ts'],
      names: [],
      empty: {},
      nested: { list: [1, -2.5e3, true, null], text: "a,b:{c}" },
    };
    expect(layoutJson(JSON.stringify(value))).toBe(
      JSON.stringify(value, null, 2),
    );
  });

  it("lays out JSON cut off mid-way, keeping every character", () => {
    const cut = '{"version":3,"mappings":"AAAA,SAAS;AACA';
    const laid = layoutJson(cut);
    expect(laid).toBe('{\n  "version": 3,\n  "mappings": "AAAA,SAAS;AACA');
    expect(laid.replace(/\s/g, "")).toBe(cut);
  });

  it("lays out a megabyte source map quickly", () => {
    const map = JSON.stringify({
      version: 3,
      sources: Array.from({ length: 2000 }, (_, i) => `src/file-${i}.ts`),
      mappings: "AAAA,SAAS;".repeat(100_000),
    });
    const started = performance.now();
    const laid = layoutJson(map);
    expect(performance.now() - started).toBeLessThan(500);
    expect(laid.split("\n").length).toBe(2006);
  });

  it("stops indenting past a depth, so deep nesting lays out in linear time", () => {
    const depth = 2_000;
    const text = "[".repeat(depth) + "1" + "]".repeat(depth);
    const started = performance.now();
    const laid = layoutJson(text);
    expect(performance.now() - started).toBeLessThan(500);
    expect(laid.replace(/\s/g, "")).toBe(text);
    const indents = laid
      .split("\n")
      .map((line) => line.length - line.trimStart().length);
    expect(Math.max(...indents)).toBe(2 * JSON_LAYOUT_LIMITS.depth);
  });

  it("gives back the text as it was when laying it out would make it too long", () => {
    // Every value a line of its own, each indented the most: far longer than the text.
    const deep = "[".repeat(JSON_LAYOUT_LIMITS.depth);
    const wide =
      deep +
      "1,".repeat(1_000_000) +
      "1" +
      "]".repeat(JSON_LAYOUT_LIMITS.depth);
    const nested = "[".repeat(100_000) + "1" + "]".repeat(100_000);
    for (const text of [wide, nested]) {
      const started = performance.now();
      expect(layoutJson(text)).toBe(text);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});
