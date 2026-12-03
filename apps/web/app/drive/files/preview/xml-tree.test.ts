import { describe, expect, it } from "bun:test";
import { XML_LIMITS, XmlTree } from "./xml-tree";

describe("XmlTree", () => {
  it("reads elements, attributes and text, decoding character references", () => {
    const result = XmlTree.read(
      `<?xml version="1.0"?><!-- note --><a:p x="1 &amp; 2"><a:t>Plan &lt;draft&gt; &#8364;5</a:t><a:br/><![CDATA[<raw>]]></a:p>`,
    );
    if (result.type !== "ready") throw new Error(result.type);
    expect(result.root.name).toBe("a:p");
    expect(result.root.attributes).toEqual({ x: "1 & 2" });
    expect(XmlTree.textOf(result.root)).toBe("Plan <draft> €5<raw>");
    expect(XmlTree.findAll(result.root, "a:br")).toHaveLength(1);
  });

  it("never expands entities a DOCTYPE declares", () => {
    const result = XmlTree.read(
      `<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa">]><x>&a;</x>`,
    );
    if (result.type !== "ready") throw new Error(result.type);
    expect(XmlTree.textOf(result.root)).toBe("&a;");
  });

  it("refuses markup nested deeper than the limit, or with too many nodes", () => {
    expect(
      XmlTree.read("<a>".repeat(10) + "</a>".repeat(10), {
        ...XML_LIMITS,
        depth: 5,
        nodes: 100,
      }),
    ).toEqual({ type: "too-large" });
    expect(
      XmlTree.read(`<a>${"<b/>".repeat(20)}</a>`, {
        ...XML_LIMITS,
        depth: 5,
        nodes: 10,
      }),
    ).toEqual({ type: "too-large" });
  });

  it("calls mismatched or unfinished markup damaged", () => {
    expect(XmlTree.read("<a><b></a>")).toEqual({ type: "damaged" });
    expect(XmlTree.read("<a>")).toEqual({ type: "damaged" });
    expect(XmlTree.read("text only")).toEqual({ type: "damaged" });
  });

  it("reads attributes in linear time, skipping malformed ones", () => {
    const result = XmlTree.read(`<a b c = "1" d='2' =e f="3 g='4'/>`);
    if (result.type !== "ready") throw new Error(result.type);
    expect(result.root.attributes).toEqual({ c: "1", d: "2" });
    for (const body of [
      "b".repeat(100_000),
      "b= ".repeat(100_000),
      'b="1"'.repeat(50_000),
      "b ".repeat(100_000),
    ]) {
      const started = performance.now();
      XmlTree.read(`<a ${body}/>`);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });

  it("refuses a tag longer than the limit", () => {
    expect(
      XmlTree.read(`<a b="${"x".repeat(100)}"/>`, {
        ...XML_LIMITS,
        tagLength: 50,
      }),
    ).toEqual({ type: "too-large" });
  });
});
