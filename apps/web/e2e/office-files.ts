import { strToU8, zipSync } from "fflate";
import { utils, write } from "xlsx";
import sharp from "sharp";
import { compoundFile } from "@nimbus/documents/compound-file.testing";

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

/**
 * A Word 97 document whose main text is `text`, in one piece unless `rest` adds more: one byte
 * per character when `compressed`, else UTF-16. Its FIB has the usual 14 words, 22 longs and 93 pairs.
 */
export function doc(
  text: string,
  {
    compressed = true,
    encrypted = false,
    /** Property change records (Prc) put before the piece table in the CLX. */
    prc = new Uint8Array(0),
    /** Pieces after `text`. */
    rest = [],
    /** How many of the last characters are endnotes rather than main text. */
    endnotes = 0,
  }: {
    compressed?: boolean;
    encrypted?: boolean;
    prc?: Uint8Array;
    rest?: { text: string; compressed: boolean }[];
    endnotes?: number;
  } = {},
) {
  // Past the FIB, which takes 32 + 2 + 14 * 2 + 2 + 22 * 4 + 2 + 93 * 8 bytes.
  const textAt = 1024;
  const pieces = [{ text, compressed }, ...rest];
  const encodedPieces = pieces.map((piece) =>
    piece.compressed ? latin1(piece.text) : utf16(piece.text),
  );
  const encoded = joined(...encodedPieces);
  const characters = pieces.reduce((sum, piece) => sum + piece.text.length, 0);
  const document = new Uint8Array(Math.max(4096, textAt + encoded.length));
  const fib = new DataView(document.buffer);
  fib.setUint16(0, 0xa5ec, true);
  fib.setUint16(2, 0xc1, true);
  fib.setUint16(0x0a, 0x0200 | (encrypted ? 0x0100 : 0), true);
  fib.setUint16(32, 14, true);
  const rgLw = 34 + 14 * 2;
  fib.setUint16(rgLw, 22, true);
  fib.setInt32(rgLw + 2 + 3 * 4, characters - endnotes, true);
  fib.setInt32(rgLw + 2 + 8 * 4, endnotes, true);
  const rgFcLcb = rgLw + 2 + 22 * 4;
  fib.setUint16(rgFcLcb, 93, true);
  document.set(encoded, textAt);

  // The table stream: a CLX of one Pcdt, whose PlcPcd holds the pieces.
  const plcSize = 4 * (pieces.length + 1) + 8 * pieces.length;
  const table = new Uint8Array(64 + prc.length + plcSize);
  table.set(prc);
  const clx = new DataView(table.buffer, prc.length);
  clx.setUint8(0, 0x02);
  clx.setUint32(1, plcSize, true);
  let character = 0;
  let at = textAt;
  pieces.forEach((piece, index) => {
    character += piece.text.length;
    clx.setUint32(5 + (index + 1) * 4, character, true);
    clx.setUint32(
      5 + (pieces.length + 1) * 4 + index * 8 + 2,
      piece.compressed ? (at * 2) | 0x40000000 : at,
      true,
    );
    at += encodedPieces[index]?.length ?? 0;
  });
  fib.setUint32(rgFcLcb + 2 + 33 * 8, 0, true);
  fib.setUint32(rgFcLcb + 2 + 33 * 8 + 4, prc.length + 5 + plcSize, true);
  return compoundFile({ WordDocument: document, "1Table": table });
}

/** A record: a container when its body is records, else an atom. */
function pptRecord(
  type: number,
  body: Uint8Array,
  container = false,
  instance = 0,
) {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, (instance << 4) | (container ? 0x0f : 0), true);
  view.setUint16(2, type, true);
  view.setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}
const joined = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const words = (...values: number[]) => {
  const out = new Uint8Array(values.length * 4);
  values.forEach((value, index) =>
    new DataView(out.buffer).setUint32(index * 4, value, true),
  );
  return out;
};
const latin1 = (text: string) =>
  Uint8Array.from(text, (char) => char.charCodeAt(0));
const utf16 = (text: string) => new Uint8Array(Buffer.from(text, "utf16le"));
const textHeader = (textType: number) => pptRecord(0x0f9f, words(textType));

/**
 * A presentation of one slide titled "Budget" with body text in its slide list and a text box
 * of its own, and a master whose text is left out.
 */
export function ppt({ encrypted = false, currentUser = true } = {}) {
  const document = pptRecord(
    0x03e8,
    pptRecord(
      0x0ff0,
      joined(
        pptRecord(0x03f3, words(2, 0, 0, 0, 0)),
        textHeader(0),
        pptRecord(0x0fa8, latin1("Budget")),
        textHeader(1),
        pptRecord(0x0fa0, utf16("Notes\rfor Sam")),
      ),
      true,
    ),
    true,
  );
  const slide = pptRecord(
    0x03ee,
    pptRecord(
      0xf00d,
      joined(textHeader(4), pptRecord(0x0fa8, latin1("Box text"))),
      true,
    ),
    true,
  );
  const master = pptRecord(
    0x03f8,
    pptRecord(
      0xf00d,
      joined(textHeader(0), pptRecord(0x0fa8, latin1("Master title"))),
      true,
    ),
    true,
  );
  const slideAt = document.length;
  const masterAt = slideAt + slide.length;
  const directoryAt = masterAt + master.length;
  const directory = pptRecord(0x1772, words((2 << 20) | 1, 0, slideAt));
  const editAt = directoryAt + directory.length;
  const edit = pptRecord(0x0ff5, words(0, 0, 0, directoryAt, 1, 0, 0));
  const stream = joined(document, slide, master, directory, edit);
  const user = joined(
    pptRecord(0x0ff6, new Uint8Array(0)).subarray(0, 8),
    words(20, encrypted ? 0xf3d1c4df : 0xe391c05f, editAt),
  );
  return compoundFile({
    "PowerPoint Document": stream,
    ...(currentUser ? { "Current User": user } : {}),
  });
}
