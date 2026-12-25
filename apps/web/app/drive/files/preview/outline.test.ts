import { describe, expect, it } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { doc, odp, odt, ppt, pptx } from "@/e2e/office-files";
import { OUTLINE_LIMITS, Outline } from "@nimbus/documents/outline";

/** A presentation of one slide holding `body`. */
const slide = (body: string) =>
  zipSync({
    "ppt/presentation.xml": strToU8(
      `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      `<Relationships><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
    ),
    "ppt/slides/slide1.xml": strToU8(
      `<p:sld><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`,
    ),
  });

/** An OpenDocument presentation of one slide holding `body`. */
const page = (body: string) =>
  zipSync({
    "content.xml": strToU8(
      `<office:document-content><office:body><office:presentation><draw:page>${body}</draw:page></office:presentation></office:body></office:document-content>`,
    ),
  });

/** A presentation of `count` slides of one bullet each; slide `damaged`, if any, is not XML. */
function slides(count: number, damaged?: number) {
  const files: Record<string, Uint8Array> = {};
  const ids: string[] = [];
  const links: string[] = [];
  for (let index = 1; index <= count; index++) {
    ids.push(`<p:sldId id="${255 + index}" r:id="rId${index}"/>`);
    links.push(
      `<Relationship Id="rId${index}" Type="slide" Target="slides/slide${index}.xml"/>`,
    );
    files[`ppt/slides/slide${index}.xml`] = strToU8(
      index === damaged
        ? "<p:sld>"
        : `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Point ${index}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
  }
  files["ppt/presentation.xml"] = strToU8(
    `<p:presentation><p:sldIdLst>${ids.join("")}</p:sldIdLst></p:presentation>`,
  );
  files["ppt/_rels/presentation.xml.rels"] = strToU8(
    `<Relationships>${links.join("")}</Relationships>`,
  );
  return zipSync(files);
}

const text = (body: string) =>
  zipSync({
    "content.xml": strToU8(
      `<office:document-content><office:body><office:text>${body}</office:text></office:body></office:document-content>`,
    ),
  });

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

  it("keeps the words around line breaks and tabs apart", () => {
    const broken = (before: string, after: string) =>
      `<p:txBody><a:p><a:r><a:t>${before}</a:t></a:r><a:br/><a:r><a:t>${after}</a:t></a:r></a:p></p:txBody>`;
    expect(
      ready(
        Outline.read(
          slide(
            `<p:sp><p:nvPr><p:ph type="title"/></p:nvPr>${broken("Annual", "Report")}</p:sp><p:sp>${broken("Under", "plan")}</p:sp>`,
          ),
          "pptx",
        ),
      ).sections,
    ).toEqual([
      {
        title: "Annual Report",
        blocks: [{ type: "item", level: 0, text: "Under plan" }],
      },
    ]);
    expect(
      ready(
        Outline.read(
          text(
            "<text:p>Name<text:tab/>Value<text:line-break/>Next<text:s/>one</text:p><table:table><table:table-row><table:table-cell><text:p>Design</text:p><text:p>team</text:p></table:table-cell></table:table-row></table:table>",
          ),
          "odt",
        ),
      ).sections[0]?.blocks,
    ).toEqual([
      { type: "paragraph", text: "Name Value Next one" },
      { type: "table", rows: [["Design team"]] },
    ]);
  });

  it("reads the text of OpenDocument shapes and groups in order, without notes or comments", () => {
    const frame = (words: string, attributes = "") =>
      `<draw:frame${attributes}><draw:text-box><text:p>${words}</text:p></draw:text-box></draw:frame>`;
    expect(
      ready(
        Outline.read(
          page(
            `<office:annotation><text:p>Comment</text:p></office:annotation><draw:custom-shape><text:p>In a shape</text:p></draw:custom-shape>${frame("Plan", ' presentation:class="title"')}<draw:g><draw:rect><text:p>In a group</text:p></draw:rect>${frame("Beside it")}</draw:g>${frame("In a frame")}<presentation:notes>${frame("Speaker note")}</presentation:notes>`,
          ),
          "odp",
        ),
      ).sections,
    ).toEqual([
      {
        title: "Plan",
        blocks: [
          { type: "paragraph", text: "In a shape" },
          { type: "paragraph", text: "In a group" },
          { type: "paragraph", text: "Beside it" },
          { type: "paragraph", text: "In a frame" },
        ],
      },
    ]);
  });

  it("leaves out text deleted with change tracking on", () => {
    expect(
      ready(
        Outline.read(
          text(
            "<text:tracked-changes><text:changed-region><text:deletion><text:p>Deleted</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Kept</text:p>",
          ),
          "odt",
        ),
      ).sections[0]?.blocks,
    ).toEqual([{ type: "paragraph", text: "Kept" }]);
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

  it("stops reading slides once the section limit is spent, never parsing the rest", () => {
    const outline = ready(
      Outline.read(
        slides(OUTLINE_LIMITS.sections + 2, OUTLINE_LIMITS.sections + 2),
        "pptx",
      ),
    );
    expect(outline.sections).toHaveLength(OUTLINE_LIMITS.sections);
    expect(outline.moreSections).toBe(true);
    const exact = ready(Outline.read(slides(3), "pptx"));
    expect(exact.sections).toHaveLength(3);
    expect(exact.moreSections).toBe(false);
  });

  it("counts a table's cells against the block limit, keeping the rows that fit", () => {
    const columns = 200;
    const row = `<table:table-row>${"<table:table-cell><text:p>1</text:p></table:table-cell>".repeat(columns)}</table:table-row>`;
    const outline = ready(
      Outline.read(
        text(
          `<text:p>Before</text:p><table:table>${row.repeat(150)}</table:table><text:p>After</text:p>`,
        ),
        "odt",
      ),
    );
    const blocks = outline.sections[0]?.blocks ?? [];
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "table"]);
    const rows = blocks[1]?.type === "table" ? blocks[1].rows : [];
    expect(rows).toHaveLength(
      Math.floor((OUTLINE_LIMITS.blocks - 1) / columns),
    );
    expect(outline.moreSections).toBe(true);
  });

  it("stops at the block limit within a document", () => {
    const outline = ready(
      Outline.read(
        text("<text:p>Line</text:p>".repeat(OUTLINE_LIMITS.blocks + 1)),
        "odt",
      ),
    );
    expect(outline.sections[0]?.blocks).toHaveLength(OUTLINE_LIMITS.blocks);
    expect(outline.moreSections).toBe(true);
    const exact = ready(
      Outline.read(
        text("<text:p>Line</text:p>".repeat(OUTLINE_LIMITS.blocks)),
        "odt",
      ),
    );
    expect(exact.moreSections).toBe(false);
  });
});
