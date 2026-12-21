import { describe, expect, test } from "bun:test";
import { BookMarkup, type BookLinks } from "./book-markup";

const epub: BookLinks = {
  kind: "epub",
  pages: new Set([
    "OEBPS/text/chapter-1.xhtml",
    "OEBPS/text/chapter-2.xhtml",
    "OEBPS/text/part0003,split_001.xhtml",
    "OEBPS/text/part%2C4.xhtml",
    "OEBPS/text/chapter 5.xhtml",
  ]),
};
const kindle: BookLinks = { kind: "kindle" };
const base = "OEBPS/text/chapter-1.xhtml";
const of = (href: string, links: BookLinks = epub) =>
  BookMarkup.destination(href, links, base);

describe("BookMarkup.destination", () => {
  test("keeps fragments and the EPUB's own pages, as the reader resolves them", () => {
    expect(of("#note-1")).toBe("keep");
    expect(of("chapter-2.xhtml")).toBe("keep");
    expect(of("chapter-2.xhtml#part")).toBe("keep");
    expect(of("../text/chapter-2.xhtml")).toBe("keep");
    expect(of("  chapter-2.xhtml ")).toBe("keep");
  });

  test("keeps encoded characters in page names as Foliate decodes them, such as Calibre's commas", () => {
    expect(of("part0003%2csplit_001.xhtml#c1")).toBe("keep");
    expect(of("part%2C4.xhtml")).toBe("keep");
    expect(of("chapter%205.xhtml")).toBe("keep");
    expect(of("chapter-2.xhtml?page=2#part")).toBe("keep");
  });

  test("keeps no resource that is not a page, nor an absolute address naming the book's own", () => {
    for (const href of [
      "../images/cover.jpg",
      "../styles/book.css",
      "https://book.invalid/OEBPS/text/chapter-2.xhtml",
      "https://invalid.invalid/OEBPS/text/chapter-2.xhtml",
      "//invalid.invalid/OEBPS/text/chapter-2.xhtml",
      "\\\\invalid.invalid/OEBPS/text/chapter-2.xhtml",
      "/\\invalid.invalid/OEBPS/text/chapter-2.xhtml",
      "OEBPS:text/chapter-2.xhtml",
      "chapter%E0.xhtml",
    ])
      expect(of(href)).toBe("inert");
  });

  test("makes every other address inert, written as it is", () => {
    for (const href of [
      "missing.xhtml",
      "../../../../etc/passwd",
      "https://remote.test/page",
      "//remote.test/page",
      "mailto:someone@remote.test",
      "kindle:pos:fid:0001:off:0000000000",
    ])
      expect(of(href)).toBe("inert");
  });

  test("makes addresses with control characters inert, however the browser would rejoin them", () => {
    for (const href of [
      "java\tscript:alert(1)",
      "chapter-2.xhtml\n",
      "\u0000#note",
      "b\rlob:https://app.test/x",
      "chapter-2.\u007fxhtml",
    ])
      expect(of(href)).toBe("inert");
    expect(of("java\tscript:alert(1)", kindle)).toBe("inert");
  });

  test("drops links to the reader's own resource addresses", () => {
    expect(of("blob:https://app.test/x")).toBe("drop");
    expect(of(" data:text/html,hi")).toBe("drop");
  });

  test("keeps a Kindle book's positions only in their own forms", () => {
    expect(of("kindle:pos:fid:0001:off:000000000A", kindle)).toBe("keep");
    expect(of("filepos:0000004157", kindle)).toBe("keep");
    expect(of("#filepos12", kindle)).toBe("keep");
    for (const href of [
      "kindle:pos:fid:0001:off:00000000ZZ",
      "kindle:pos:fid:0001",
      "kindle:embed:0001?mime=text/html",
      "filepos:12a",
      "chapter-2.xhtml",
      "https://remote.test/page",
    ])
      expect(of(href, kindle)).toBe("inert");
  });
});
