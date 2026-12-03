import { describe, expect, it } from "bun:test";
import { strToU8, unzipSync } from "fflate";
import { docx } from "@/e2e/office-files";
import { DOCX_LIMITS, DocxBudget } from "./docx-budget";

const rels = (entries: string) =>
  strToU8(
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries}</Relationships>`,
  );
const relation = (id: string, type: string, target: string) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const picture = (id: string) =>
  `<w:p><w:r><w:drawing><a:blip r:embed="${id}"/></w:drawing></w:r></w:p>`;
const document = (body: string) =>
  strToU8(
    `<?xml version="1.0"?><w:document xmlns:w="w" xmlns:r="r" xmlns:a="a"><w:body>${body}<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/></w:sectPr></w:body></w:document>`,
  );

/**
 * A document whose body is `body`, with a header showing a picture of `pictureBytes`, and a
 * styles part in which Title starts a page, and Chapter, based on it, does too.
 */
function files(body: string, pictureBytes = 40_000) {
  return {
    "word/document.xml": document(body),
    "word/_rels/document.xml.rels": rels(
      relation("rIdHeader", "header", "header1.xml") +
        relation("rIdPicture", "image", "media/picture.png"),
    ),
    "word/header1.xml": strToU8(
      `<?xml version="1.0"?><w:hdr xmlns:w="w" xmlns:r="r" xmlns:a="a">${picture("rIdLogo")}</w:hdr>`,
    ),
    "word/_rels/header1.xml.rels": rels(
      relation("rIdLogo", "image", "media/picture.png"),
    ),
    "word/styles.xml": strToU8(
      `<?xml version="1.0"?><w:styles xmlns:w="w"><w:style w:styleId="Title"><w:pPr><w:pageBreakBefore/></w:pPr></w:style><w:style w:styleId="Chapter"><w:basedOn w:val="Title"/></w:style><w:style w:styleId="Plain"><w:pPr><w:pageBreakBefore w:val="0"/></w:pPr></w:style></w:styles>`,
    ),
    "word/media/picture.png": new Uint8Array(pictureBytes),
  };
}

const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
const styled = (style: string) =>
  `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr></w:p>`;

describe("DocxBudget", () => {
  it("lets an ordinary document through", async () => {
    const ordinary = unzipSync(await docx());
    expect(DocxBudget.fits(ordinary)).toBe(true);
    expect(DocxBudget.cost(ordinary).images).toBe(1);
  });

  it("counts a header once for every page it is drawn on", () => {
    const one = DocxBudget.cost(files(""));
    expect(one.images).toBe(1);
    // A page break, a section's end, and paragraphs whose styles start a page: four more pages.
    const five = DocxBudget.cost(
      files(
        pageBreak +
          "<w:p><w:pPr><w:sectPr/></w:pPr></w:p>" +
          styled("Title") +
          styled("Chapter") +
          styled("Plain"),
      ),
    );
    expect(five.images).toBe(5);
  });

  it("refuses a picture repeated past the limits, in a header or the body", () => {
    expect(DocxBudget.fits(files(pageBreak.repeat(100)))).toBe(true);
    // Each page draws the header's 40 KB picture again: about 106 MB of data URLs.
    expect(DocxBudget.fits(files(pageBreak.repeat(2_000)))).toBe(false);
    expect(
      DocxBudget.fits(
        files(picture("rIdPicture").repeat(DOCX_LIMITS.images + 1), 10),
      ),
    ).toBe(false);
  });

  it("refuses a document of too many elements", () => {
    expect(
      DocxBudget.fits(files("<w:p/>".repeat(DOCX_LIMITS.nodes + 1), 10)),
    ).toBe(false);
  });

  it("estimates a large document in linear time", () => {
    const started = performance.now();
    const large = DocxBudget.cost(
      files(
        `<w:p><w:r><w:t>${"x".repeat(1_000)}</w:t></w:r></w:p>`.repeat(30_000),
      ),
    );
    expect(performance.now() - started).toBeLessThan(500);
    expect(large.renderedBytes).toBeGreaterThan(30_000_000);
  });
});
