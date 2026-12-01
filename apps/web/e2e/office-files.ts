import { strToU8, zipSync } from "fflate";
import { utils, write } from "xlsx";
import sharp from "sharp";

const namespaces = [
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"',
].join(" ");

const paragraph = (text: string, run = "") =>
  `<w:p><w:r>${run}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** A picture 200×100pt, from the relationship `id`: `embed` for a part, `link` for a URL. */
const picture = (attribute: "r:embed" | "r:link", id: string) =>
  `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="2540000" cy="1270000"/><wp:docPr id="1" name="Picture"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Picture"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip ${attribute}="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="1270000"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

const cell = (text: string) =>
  `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${paragraph(text)}</w:tc>`;

/** The picture's colour, a blue that stands out against the page. */
export const pictureColour = { r: 51, g: 102, b: 204 };

/**
 * A small Word document: a title, text, a table, an embedded picture and a link. It also
 * holds what a preview must never follow: a picture and a link that point off the document.
 */
export async function docx() {
  const png = await sharp({
    create: { width: 400, height: 200, channels: 3, background: pictureColour },
  })
    .png()
    .toBuffer();
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${namespaces}><w:body>
${paragraph("Quarterly budget review", '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:b/><w:sz w:val="40"/></w:rPr>')}
${paragraph("Spending stayed close to plan for every team this quarter, with travel the only line that ran over by more than a tenth of its budget.")}
<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/></w:tblPr><w:tr>${cell("Team")}${cell("Actual")}</w:tr><w:tr>${cell("Design")}${cell("10,400")}</w:tr></w:tbl>
${picture("r:embed", "rIdPicture")}
${picture("r:link", "rIdRemotePicture")}
<w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>Budget notes</w:t></w:r></w:hyperlink></w:p>
<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body></w:document>`;
  return zipSync({
    "[Content_Types].xml":
      strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    "_rels/.rels":
      strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/_rels/document.xml.rels":
      strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdPicture" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/picture.png"/><Relationship Id="rIdRemotePicture" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://127.0.0.1:9/remote.png" TargetMode="External"/><Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/notes" TargetMode="External"/></Relationships>`),
    "word/document.xml": strToU8(document),
    "word/media/picture.png": new Uint8Array(png),
  });
}

/** A workbook of two sheets, Budget and Notes, in `bookType`. */
export function workbook(bookType: "xlsx" | "ods" | "xls") {
  const book = utils.book_new();
  utils.book_append_sheet(
    book,
    utils.aoa_to_sheet([
      ["Team", "Plan", "Actual"],
      ["Design", 12000, 10400],
      ["Photos", 8000, 9300],
    ]),
    "Budget",
  );
  utils.book_append_sheet(
    book,
    utils.aoa_to_sheet([["Checked by Sam"]]),
    "Notes",
  );
  const bytes: unknown = write(book, { type: "array", bookType });
  if (!(bytes instanceof ArrayBuffer))
    throw new Error("SheetJS wrote no bytes for the test workbook.");
  return new Uint8Array(bytes);
}
