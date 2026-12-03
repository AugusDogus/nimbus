import { describe, expect, it } from "bun:test";
import { doc, odp, odt, ppt, pptx } from "@/e2e/office-files";
import { Outline } from "./outline";

const ready = (outline: Outline) => {
  if (outline.type !== "ready") throw new Error(outline.type);
  return outline;
};

describe("Outline.read", () => {
  it("reads slides in order: titles, bullets with levels, pictures and tables", async () => {
    for (const [format, bytes] of [
      ["pptx", await pptx()],
      ["odp", await odp()],
    ] as const) {
      const outline = ready(Outline.read(bytes, format));
      expect(outline.sections.map((section) => section.title)).toEqual([
        "Quarterly budget review",
        "Spending by team",
      ]);
      const [first, second] = outline.sections;
      expect(first?.blocks).toContainEqual({
        type: "item",
        level: 0,
        text: "Design came in under plan",
      });
      // The picture inside the package shows; the one linked from outside it is left out.
      expect(
        first?.blocks.filter((block) => block.type === "image"),
      ).toHaveLength(1);
      expect(Object.values(outline.images).map((image) => image.mime)).toEqual([
        "image/png",
      ]);
      expect(second?.blocks).toEqual([
        {
          type: "table",
          rows: [
            ["Team", "Actual"],
            ["Design", "10,400"],
          ],
        },
      ]);
    }
    const levels = ready(Outline.read(await pptx(), "pptx")).sections[0]
      ?.blocks;
    expect(levels).toContainEqual({
      type: "item",
      level: 1,
      text: "Two subscriptions cancelled",
    });
  });

  it("reads OpenDocument text as headings, paragraphs, lists, tables and pictures", async () => {
    const outline = ready(Outline.read(await odt(), "odt"));
    expect(outline.sections).toEqual([
      {
        title: null,
        blocks: [
          { type: "heading", level: 1, text: "Quarterly budget review" },
          {
            type: "paragraph",
            text: "Spending stayed close to plan for every team.",
          },
          { type: "item", level: 0, text: "Design came in under plan" },
          {
            type: "table",
            rows: [
              ["Team", "Actual"],
              ["Design", "10,400"],
            ],
          },
          { type: "image", path: "Pictures/picture.png" },
        ],
      },
    ]);
  });

  it("reads Word and PowerPoint 97-2003 files as paragraphs and slides", () => {
    expect(ready(Outline.read(doc("Budget\rNotes\r"), "doc")).sections).toEqual(
      [
        {
          title: null,
          blocks: [
            { type: "paragraph", text: "Budget" },
            { type: "paragraph", text: "Notes" },
          ],
        },
      ],
    );
    expect(ready(Outline.read(ppt(), "ppt")).sections).toEqual([
      {
        title: "Budget",
        blocks: [
          { type: "paragraph", text: "Notes" },
          { type: "paragraph", text: "for Sam" },
          { type: "paragraph", text: "Box text" },
        ],
      },
    ]);
    expect(Outline.read(doc("Hidden\r", { encrypted: true }), "doc")).toEqual({
      type: "encrypted",
    });
  });

  it("calls a package without its main part damaged", () => {
    expect(Outline.read(new Uint8Array([1, 2, 3]), "pptx")).toEqual({
      type: "damaged",
    });
  });
});
