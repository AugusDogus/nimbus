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

const png = () =>
  sharp({
    create: { width: 400, height: 200, channels: 3, background: pictureColour },
  })
    .png()
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer));

const relationshipsXml = (entries: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries}</Relationships>`;

/** Two slides: a title with bullets and a picture, then a table. */
export async function pptx() {
  const slide = (body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`;
  const shape = (placeholder: string, paragraphs: string) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape"/><p:cNvSpPr/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:txBody>${paragraphs}</p:txBody></p:sp>`;
  const paragraph = (text: string, level = 0) =>
    `<a:p><a:pPr lvl="${level}"/><a:r><a:t>${text}</a:t></a:r></a:p>`;
  return zipSync({
    "ppt/presentation.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      relationshipsXml(
        `<Relationship Id="rId2" Type="slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="slide" Target="slides/slide2.xml"/>`,
      ),
    ),
    "ppt/slides/slide1.xml": strToU8(
      slide(
        shape('<p:ph type="title"/>', paragraph("Quarterly budget review")) +
          shape(
            "",
            paragraph("Design came in under plan") +
              paragraph("Two subscriptions cancelled", 1),
          ) +
          `<p:pic><p:blipFill><a:blip r:embed="rIdPicture"/></p:blipFill></p:pic><p:pic><p:blipFill><a:blip r:embed="rIdRemote"/></p:blipFill></p:pic>`,
      ),
    ),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(
      relationshipsXml(
        `<Relationship Id="rIdPicture" Type="image" Target="../media/picture.png"/><Relationship Id="rIdRemote" Type="image" Target="http://127.0.0.1:9/remote.png" TargetMode="External"/>`,
      ),
    ),
    "ppt/slides/slide2.xml": strToU8(
      slide(
        shape('<p:ph type="title"/>', paragraph("Spending by team")) +
          `<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody>${paragraph("Team")}</a:txBody></a:tc><a:tc><a:txBody>${paragraph("Actual")}</a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody>${paragraph("Design")}</a:txBody></a:tc><a:tc><a:txBody>${paragraph("10,400")}</a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
      ),
    ),
    "ppt/media/picture.png": await png(),
  });
}

const odfContent = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:body>${body}</office:body></office:document-content>`;

const odfTable = `<table:table><table:table-row><table:table-cell><text:p>Team</text:p></table:table-cell><table:table-cell><text:p>Actual</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>Design</text:p></table:table-cell><table:table-cell><text:p>10,400</text:p></table:table-cell></table:table-row></table:table>`;

/** An OpenDocument text: a heading, text, a list, a table and a picture. */
export async function odt() {
  return zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.text"),
    "content.xml": strToU8(
      odfContent(
        `<office:text><text:h text:outline-level="1">Quarterly budget review</text:h><text:p>Spending stayed close to plan for every team.</text:p><text:list><text:list-item><text:p>Design came in under plan</text:p></text:list-item></text:list>${odfTable}<text:p><draw:frame><draw:image xlink:href="Pictures/picture.png"/></draw:frame><draw:frame><draw:image xlink:href="http://127.0.0.1:9/remote.png"/></draw:frame></text:p></office:text>`,
      ),
    ),
    "Pictures/picture.png": await png(),
  });
}

/** An OpenDocument presentation of two slides, like pptx(). */
export async function odp() {
  const title = (text: string) =>
    `<draw:frame presentation:class="title"><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame>`;
  return zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.presentation"),
    "content.xml": strToU8(
      odfContent(
        `<office:presentation><draw:page draw:name="One">${title("Quarterly budget review")}<draw:frame><draw:text-box><text:list><text:list-item><text:p>Design came in under plan</text:p></text:list-item></text:list></draw:text-box></draw:frame><draw:frame><draw:image xlink:href="Pictures/picture.png"/></draw:frame></draw:page><draw:page draw:name="Two">${title("Spending by team")}<draw:frame>${odfTable}</draw:frame></draw:page></office:presentation>`,
      ),
    ),
    "Pictures/picture.png": await png(),
  });
}

/** An RTF document: a heading line, text and a PNG picture. */
export async function rtf() {
  const hex = Buffer.from(await png()).toString("hex");
  return strToU8(
    String.raw`{\rtf1\ansi{\fonttbl{\f0 Calibri;}}\f0 {\b Quarterly budget review}\par Design came in under plan.\par{\pict\pngblip\picw400\pich200 ` +
      hex +
      String.raw`}\par}`,
  );
}
