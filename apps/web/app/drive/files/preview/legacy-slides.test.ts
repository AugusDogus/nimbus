import { describe, expect, it } from "bun:test";
import { compoundFile } from "./compound-file.testing";
import { LegacySlides } from "./legacy-slides";

/** A record: a container when its body is records, else an atom. */
function rec(type: number, body: Uint8Array, container = false, instance = 0) {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, (instance << 4) | (container ? 0x0f : 0), true);
  view.setUint16(2, type, true);
  view.setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const u32 = (...values: number[]) => {
  const out = new Uint8Array(values.length * 4);
  values.forEach((value, index) =>
    new DataView(out.buffer).setUint32(index * 4, value, true),
  );
  return out;
};
const bytes = (text: string) =>
  Uint8Array.from(text, (char) => char.charCodeAt(0));
const chars = (text: string) => new Uint8Array(Buffer.from(text, "utf16le"));
const header = (textType: number) => rec(0x0f9f, u32(textType));

/**
 * A presentation of one slide titled "Budget" with body text in its slide list and a text box
 * of its own, and a master whose text is left out.
 */
function presentation({ encrypted = false, currentUser = true } = {}) {
  const document = rec(
    0x03e8,
    rec(
      0x0ff0,
      concat(
        rec(0x03f3, u32(2, 0, 0, 0, 0)),
        header(0),
        rec(0x0fa8, bytes("Budget")),
        header(1),
        rec(0x0fa0, chars("Notes\rfor Sam")),
      ),
      true,
    ),
    true,
  );
  const slide = rec(
    0x03ee,
    rec(0xf00d, concat(header(4), rec(0x0fa8, bytes("Box text"))), true),
    true,
  );
  const master = rec(
    0x03f8,
    rec(0xf00d, concat(header(0), rec(0x0fa8, bytes("Master title"))), true),
    true,
  );
  const slideAt = document.length;
  const masterAt = slideAt + slide.length;
  const directoryAt = masterAt + master.length;
  const directory = rec(0x1772, u32((2 << 20) | 1, 0, slideAt));
  const editAt = directoryAt + directory.length;
  const edit = rec(0x0ff5, u32(0, 0, 0, directoryAt, 1, 0, 0));
  const stream = concat(document, slide, master, directory, edit);
  const user = concat(
    rec(0x0ff6, new Uint8Array(0)).subarray(0, 8),
    u32(20, encrypted ? 0xf3d1c4df : 0xe391c05f, editAt),
  );
  return compoundFile({
    "PowerPoint Document": stream,
    ...(currentUser ? { "Current User": user } : {}),
  });
}

describe("LegacySlides.read", () => {
  it("reads each slide's title, body and text boxes", () => {
    expect(LegacySlides.read(presentation())).toEqual({
      type: "ready",
      slides: [
        { title: "Budget", paragraphs: ["Notes", "for Sam", "Box text"] },
      ],
    });
  });

  it("reads all text but the masters' when its edits cannot be followed", () => {
    expect(LegacySlides.read(presentation({ currentUser: false }))).toEqual({
      type: "ready",
      slides: [
        { title: null, paragraphs: ["Budget", "Notes", "for Sam", "Box text"] },
      ],
    });
  });

  it("says an encrypted presentation is encrypted, and a broken one damaged", () => {
    expect(LegacySlides.read(presentation({ encrypted: true }))).toEqual({
      type: "encrypted",
    });
    expect(LegacySlides.read(new Uint8Array(1000))).toEqual({
      type: "damaged",
    });
  });
});
