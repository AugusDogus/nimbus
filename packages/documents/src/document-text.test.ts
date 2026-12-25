import { describe, expect, it } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { utils, write } from "xlsx";
import { compoundFile } from "./compound-file.testing";
import { DocumentText } from "./document-text";
import { SheetText } from "./sheet-text";
import { zipBomb } from "./zip-bomb.testing";

const word = (body: string, extra: Record<string, Uint8Array> = {}) =>
  zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`,
    ),
    ...extra,
  });

const paragraph = (...runs: string[]) =>
  `<w:p>${runs.map((run) => `<w:r>${run}</w:r>`).join("")}</w:p>`;

describe("DocumentText docx", () => {
  it("reads paragraphs, tabs and breaks, and skips field codes and deletions", () => {
    const bytes = word(
      paragraph("<w:t>Budget</w:t>", "<w:tab/>", "<w:t>2026</w:t>") +
        paragraph(
          '<w:instrText xml:space="preserve"> PAGE </w:instrText>',
          "<w:t>Plan</w:t>",
          "<w:delText>removed</w:delText>",
          "<w:br/>",
          "<w:t>for Sam &amp; Alex</w:t>",
        ) +
        `<w:tbl><w:tr><w:tc>${paragraph("<w:t>Cell</w:t>")}</w:tc></w:tr></w:tbl>`,
    );
    expect(DocumentText.read(bytes, "docx")).toEqual({
      type: "text",
      text: "Budget 2026\nPlan\nfor Sam & Alex\nCell",
      partial: false,
    });
  });

  it("keeps a text box's paragraphs apart from each other and from the text around them", () => {
    const box = `<w:pict><w:txbxContent>${paragraph("<w:t>Heading</w:t>")}${paragraph("<w:t>Body</w:t>")}</w:txbxContent></w:pict>`;
    expect(
      DocumentText.read(
        word(paragraph("<w:t>Before</w:t>", box, "<w:t>After</w:t>")),
        "docx",
      ),
    ).toMatchObject({ text: "Before\nHeading\nBody\nAfter" });
  });

  it("adds footnotes and endnotes after the main text", () => {
    const notes = (tag: string, text: string) =>
      strToU8(
        `<w:${tag} xmlns:w="w">${paragraph(`<w:t>${text}</w:t>`)}</w:${tag}>`,
      );
    const bytes = word(paragraph("<w:t>Main</w:t>"), {
      "word/footnotes.xml": notes("footnotes", "Footnote"),
      "word/endnotes.xml": notes("endnotes", "Endnote"),
    });
    expect(DocumentText.read(bytes, "docx")).toMatchObject({
      text: "Main\nFootnote\nEndnote",
    });
  });

  it("cuts the text at the limit and says so", () => {
    const bytes = word(
      paragraph("<w:t>first line</w:t>") + paragraph("<w:t>second line</w:t>"),
    );
    expect(DocumentText.read(bytes, "docx", 15)).toEqual({
      type: "text",
      text: "first line\nsec",
      partial: true,
    });
  });

  it("names an encrypted package, and a damaged one", () => {
    expect(
      DocumentText.read(
        compoundFile({ EncryptionInfo: new Uint8Array(8) }),
        "docx",
      ),
    ).toEqual({ type: "encrypted" });
    expect(DocumentText.read(strToU8("not a zip"), "docx")).toEqual({
      type: "damaged",
    });
    expect(
      DocumentText.read(zipSync({ "other.xml": strToU8("<a/>") }), "docx"),
    ).toEqual({ type: "damaged" });
  });
});

describe("DocumentText outline formats", () => {
  it("reads an OpenDocument text's paragraphs and table rows", () => {
    const bytes = zipSync({
      mimetype: strToU8("application/vnd.oasis.opendocument.text"),
      "content.xml": strToU8(
        `<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="b"><office:body><office:text><text:h text:outline-level="1">Trip notes</text:h><text:p>Train at nine</text:p><table:table><table:table-row><table:table-cell><text:p>Day</text:p></table:table-cell><table:table-cell><text:p>Plan</text:p></table:table-cell></table:table-row></table:table></office:text></office:body></office:document-content>`,
      ),
    });
    expect(DocumentText.read(bytes, "odt")).toEqual({
      type: "text",
      text: "Trip notes\nTrain at nine\nDay Plan",
      partial: false,
    });
  });

  it("reads RTF", () => {
    expect(
      DocumentText.read(
        strToU8("{\\rtf1\\ansi Deposit due\\par Friday}"),
        "rtf",
      ),
    ).toEqual({ type: "text", text: "Deposit due\nFriday", partial: false });
  });
});

describe("DocumentText plain and subtitles", () => {
  it("decodes UTF-8 and UTF-16 text and cuts it at the limit", () => {
    expect(DocumentText.read(strToU8("héllo world"), "plain")).toEqual({
      type: "text",
      text: "héllo world",
      partial: false,
    });
    const utf16 = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
    expect(DocumentText.read(utf16, "plain")).toMatchObject({ text: "hi" });
    expect(DocumentText.read(strToU8("abcdef"), "plain", 3)).toEqual({
      type: "text",
      text: "abc",
      partial: true,
    });
  });

  it("keeps what SubRip and WebVTT cues say, without numbers, timings, notes or tags", () => {
    const srt =
      "1\r\n00:00:01,000 --> 00:00:02,000\r\n<i>Hello there</i>\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nNote: the train leaves\r\n";
    expect(DocumentText.read(strToU8(srt), "subtitles")).toMatchObject({
      text: "Hello there\nNote: the train leaves",
    });
    const vtt =
      "WEBVTT\n\nNOTE made by hand\n\n00:01.000 --> 00:02.000 align:start\nGood morning\n";
    expect(DocumentText.read(strToU8(vtt), "subtitles")).toMatchObject({
      text: "Good morning",
    });
  });

  it("keeps SubStation Alpha dialogue without its fields or override codes", () => {
    const ass = [
      "[Script Info]",
      "Title: Sample",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\i1}Wait, what?\\NNo way",
    ].join("\n");
    expect(DocumentText.read(strToU8(ass), "subtitles")).toEqual({
      type: "text",
      text: "Wait, what? No way",
      partial: false,
    });
  });
});

describe("SheetText", () => {
  const book = (bookType: "xlsx" | "ods" | "xls") => {
    const workbook = utils.book_new();
    utils.book_append_sheet(
      workbook,
      utils.aoa_to_sheet([
        ["Item", "Cost"],
        ["Flowers deposit", 300],
        [],
        ["Music, live", 1200],
      ]),
      "Budget",
    );
    const bytes: unknown = write(workbook, { type: "array", bookType });
    if (!(bytes instanceof ArrayBuffer))
      throw new Error("SheetJS wrote no bytes for the test workbook.");
    return new Uint8Array(bytes);
  };

  it.each(["xlsx", "ods", "xls"] as const)(
    "reads each sheet's name and rows from %s",
    (format) => {
      expect(SheetText.read(book(format), format)).toEqual({
        type: "text",
        text: "Budget\nItem Cost\nFlowers deposit 300\nMusic, live 1200",
        partial: false,
      });
    },
  );

  it("cuts the text at the limit", () => {
    expect(SheetText.read(book("xlsx"), "xlsx", 20)).toEqual({
      type: "text",
      text: "Budget\nItem Cost\nFl",
      partial: true,
    });
  });

  it("refuses a package past the unpacking limits before SheetJS reads it", () => {
    const bomb = zipBomb("xl/workbook.xml", 201 * 1024 * 1024);
    expect(SheetText.read(bomb, "xlsx")).toEqual({ type: "too-large" });
  });

  it("names an encrypted workbook and a damaged one", () => {
    expect(
      SheetText.read(
        compoundFile({ EncryptionInfo: new Uint8Array(8) }),
        "xlsx",
      ),
    ).toEqual({ type: "encrypted" });
    expect(SheetText.read(strToU8("PK\u0003\u0004 broken"), "xlsx")).toEqual({
      type: "damaged",
    });
  });
});
