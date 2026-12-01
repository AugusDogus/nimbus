import { describe, expect, it } from "bun:test";
import { XmlTree } from "./xml-tree";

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
        depth: 5,
        nodes: 100,
      }),
    ).toEqual({ type: "too-large" });
    expect(
      XmlTree.read(`<a>${"<b/>".repeat(20)}</a>`, { depth: 5, nodes: 10 }),
    ).toEqual({ type: "too-large" });
  });

  it("calls mismatched or unfinished markup damaged", () => {
    expect(XmlTree.read("<a><b></a>")).toEqual({ type: "damaged" });
    expect(XmlTree.read("<a>")).toEqual({ type: "damaged" });
    expect(XmlTree.read("text only")).toEqual({ type: "damaged" });
  });
});
