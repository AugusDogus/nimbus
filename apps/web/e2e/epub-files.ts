import { strToU8, zipSync, type Zippable } from "fflate";
import sharp from "sharp";

/** The cover's colour, which a thumbnail and the card's picture show. */
export const coverColour = { r: 204, g: 51, b: 102 };

const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Sentences enough to fill several pages of a phone's screen. */
const prose = (chapter: number) =>
  Array.from(
    { length: 24 },
    (_, index) =>
      `<p>Paragraph ${index + 1} of chapter ${chapter}. The river ran slowly past the mill, and the boats waited at the landing for the morning tide to lift them clear of the mud.</p>`,
  ).join("\n");

export const chapterPage = (title: string, body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${escape(title)}</title></head>
<body><h1>${escape(title)}</h1>
${body}
</body></html>`;

export type EpubFixture = {
  title?: string;
  author?: string;
  /** How the package names its cover: EPUB 3's `cover-image`, EPUB 2's meta, or none. */
  cover?: "epub3" | "epub2" | "none";
  chapters?: number;
  /** Markup put at the start of the first chapter's body, as written. */
  firstChapter?: string;
  /** Entries added to the book as they are. */
  extra?: Zippable;
  /** Pages after the chapters, each with the media type its manifest item declares. */
  pages?: readonly BookPage[];
};

/** A page of the spine, at `href` within `OEBPS/`, listed in the contents as `title`. */
export type BookPage = {
  title: string;
  href: string;
  type: string;
  content: string;
};

/**
 * A small EPUB 3 book with a navigation document, `chapters` chapters of prose titled
 * "Chapter 1" onwards, and a cover picture, generated here: no real book is ever committed.
 */
export async function epub({
  title = "The Mill on the River",
  author = "A. Writer",
  cover = "epub3",
  chapters = 3,
  firstChapter = "",
  extra = {},
  pages = [],
}: EpubFixture = {}) {
  const png = await sharp({
    create: { width: 300, height: 450, channels: 3, background: coverColour },
  })
    .png()
    .toBuffer();
  const names = Array.from({ length: chapters }, (_, index) => index + 1);
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:uuid:00000000-0000-4000-8000-000000000000</dc:identifier>
<dc:title>${escape(title)}</dc:title>
<dc:creator>${escape(author)}</dc:creator>
<dc:language>en</dc:language>
${cover === "epub2" ? '<meta name="cover" content="cover-picture"/>' : ""}
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="cover-picture" href="images/cover.png" media-type="image/png"${cover === "epub3" ? ' properties="cover-image"' : ""}/>
${names.map((n) => `<item id="c${n}" href="text/chapter-${n}.xhtml" media-type="application/xhtml+xml"/>`).join("\n")}
${pages.map((page, index) => `<item id="p${index}" href="${page.href}" media-type="${page.type}"/>`).join("\n")}
</manifest>
<spine>
${names.map((n) => `<itemref idref="c${n}"/>`).join("\n")}
${pages.map((_, index) => `<itemref idref="p${index}"/>`).join("\n")}
</spine>
</package>`;
  const nav = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body><nav epub:type="toc"><ol>
${names.map((n) => `<li><a href="text/chapter-${n}.xhtml">Chapter ${n}</a></li>`).join("\n")}
${pages.map((page) => `<li><a href="${page.href}">${escape(page.title)}</a></li>`).join("\n")}
</ol></nav></body></html>`;
  const files: Zippable = {
    // First and stored, as the format asks.
    mimetype: [strToU8("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": strToU8(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`),
    "OEBPS/content.opf": strToU8(opf),
    "OEBPS/nav.xhtml": strToU8(nav),
    "OEBPS/images/cover.png": png,
    ...Object.fromEntries(
      names.map((n) => [
        `OEBPS/text/chapter-${n}.xhtml`,
        strToU8(
          chapterPage(`Chapter ${n}`, (n === 1 ? firstChapter : "") + prose(n)),
        ),
      ]),
    ),
    ...Object.fromEntries(
      pages.map((page) => [`OEBPS/${page.href}`, strToU8(page.content)]),
    ),
    ...extra,
  };
  return zipSync(files);
}
