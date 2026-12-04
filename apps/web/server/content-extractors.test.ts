import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { utils, write } from "xlsx";
import { zipBomb } from "@nimbus/documents/zip-bomb.testing";
import { ContentExtractors } from "./content-extractors";

let directory = "";
const file = (name: string, bytes: Uint8Array) => {
  const at = path.join(directory, name);
  writeFileSync(at, bytes);
  return at;
};

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "nimbus-extract-"));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const docx = (text: string) =>
  zipSync({
    "word/document.xml": strToU8(
      `<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    ),
  });

/** A one-page PDF saying `line`, as pdftotext reads it. */
function pdf(line: string) {
  const content = deflateSync(`BT /F1 12 Tf 72 720 Td (${line}) Tj ET`);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
  ];
  const parts: Buffer[] = [Buffer.from("%PDF-1.5\n")];
  const offsets: number[] = [];
  let at = parts[0]?.length ?? 0;
  const push = (part: Buffer) => {
    parts.push(part);
    at += part.length;
  };
  objects.forEach((object, index) => {
    offsets.push(at);
    push(Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`));
  });
  offsets.push(at);
  push(
    Buffer.concat([
      Buffer.from(
        `5 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`,
      ),
      content,
      Buffer.from("\nendstream\nendobj\n"),
    ]),
  );
  push(
    Buffer.from(
      `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

describe("ContentExtractors", () => {
  it("reads documents and spreadsheets in its bounded process", async () => {
    const extractors = ContentExtractors.create();
    try {
      expect(
        await extractors.extract({
          path: file("notes.docx", docx("Deposit due Friday")),
          format: { reader: "document", format: "docx" },
          limit: 1000,
        }),
      ).toEqual({ type: "text", text: "Deposit due Friday", partial: false });
      const book = utils.book_new();
      utils.book_append_sheet(
        book,
        utils.aoa_to_sheet([["Total", 9350]]),
        "Plan",
      );
      const bytes: unknown = write(book, { type: "array", bookType: "xlsx" });
      if (!(bytes instanceof ArrayBuffer)) throw new Error("No workbook");
      expect(
        await extractors.extract({
          path: file("plan.xlsx", new Uint8Array(bytes)),
          format: { reader: "sheet", format: "xlsx" },
          limit: 1000,
        }),
      ).toEqual({ type: "text", text: "Plan\nTotal 9350", partial: false });
    } finally {
      extractors.close();
    }
  });

  it("refuses a document that unpacks past the limits", async () => {
    const extractors = ContentExtractors.create();
    try {
      const bomb = zipBomb("word/document.xml", 250 * 1024 * 1024);
      expect(
        await extractors.extract({
          path: file("bomb.docx", bomb),
          format: { reader: "document", format: "docx" },
          limit: 1000,
        }),
      ).toEqual({ type: "too-large" });
    } finally {
      extractors.close();
    }
  });

  it("kills a process past its deadline and reads the next file in a new one", async () => {
    const extractors = ContentExtractors.create({
      timeoutMs: 300,
      script: path.join(
        import.meta.dir,
        "content-extract-misbehaving.child-testing.ts",
      ),
    });
    const format = { reader: "document", format: "docx" } as const;
    try {
      const first = await extractors.extract({
        path: "a.docx",
        format,
        limit: 10,
      });
      if (first.type !== "text") throw new Error("No first answer");
      const pid = first.text.split(" ")[0];
      expect(
        await extractors.extract({ path: "hang.docx", format, limit: 10 }),
      ).toMatchObject({ type: "timeout" });
      const after = await extractors.extract({
        path: "b.docx",
        format,
        limit: 10,
      });
      expect(after.type).toBe("text");
      if (after.type === "text") expect(after.text.split(" ")[0]).not.toBe(pid);
      expect(
        await extractors.extract({ path: "crash.docx", format, limit: 10 }),
      ).toMatchObject({ type: "failed" });
      expect(
        await extractors.extract({ path: "c.docx", format, limit: 10 }),
      ).toMatchObject({ type: "text" });
    } finally {
      extractors.close();
    }
  });

  it.skipIf(Bun.which("pdftotext") === null)(
    "reads a PDF's text with pdftotext, cut at the limit",
    async () => {
      const extractors = ContentExtractors.create();
      const at = file("guide.pdf", pdf("Train leaves at nine"));
      expect(await extractors.pdf(at, 1000)).toMatchObject({
        type: "text",
        partial: false,
      });
      const read = await extractors.pdf(at, 1000);
      if (read.type !== "text") throw new Error("No text");
      expect(read.text.trim()).toBe("Train leaves at nine");
      expect(await extractors.pdf(at, 5)).toEqual({
        type: "text",
        text: "Train",
        partial: true,
      });
      expect(
        await extractors.pdf(
          file("broken.pdf", strToU8("%PDF-1.5 nonsense")),
          1000,
        ),
      ).toEqual({ type: "damaged" });
    },
  );

  it("says PDFs cannot be read without pdftotext", async () => {
    const extractors = ContentExtractors.create({ pdftotext: null });
    expect(await extractors.pdf("guide.pdf", 1000)).toMatchObject({
      type: "failed",
    });
  });
});
