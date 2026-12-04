import { describe, expect, it } from "bun:test";
import { Chunks, MAX_PIECES } from "./content-chunks";
import { WordPiece } from "./content-wordpiece";

// Each word "w<n>" is one piece; "long" is three.
const vocab = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "long", "##er", "##est"];
for (let n = 0; n < 2000; n++) vocab.push(`w${n}`);
const tokenizer = WordPiece.fromVocab(vocab.join("\n"));
const id = (n: number) => 7 + n;

const text = (count: number) =>
  Array.from({ length: count }, (_, n) => `w${n}`).join(" ");

describe("Chunks.of", () => {
  it("keeps a short text whole, between the model's markers", () => {
    expect(Chunks.of("w0 w1  w2", tokenizer)).toEqual([
      { start: 0, end: 9, ids: [2, id(0), id(1), id(2), 3] },
    ]);
  });

  it("gives nothing for a text without words", () => {
    expect(Chunks.of(" \n\t ", tokenizer)).toEqual([]);
  });

  it("cuts long text into windows of at most the model's pieces, overlapping by whole words", () => {
    const source = text(600);
    const chunks = Chunks.of(source, tokenizer);
    expect(chunks.length).toBe(3);
    for (const chunk of chunks) {
      expect(chunk.ids.length).toBeLessThanOrEqual(MAX_PIECES + 2);
      expect(chunk.ids[0]).toBe(2);
      expect(chunk.ids.at(-1)).toBe(3);
      // Each span is whole words of the text, matching the ids.
      const words = source.slice(chunk.start, chunk.end).split(" ");
      expect(words.map((word) => id(Number(word.slice(1))))).toEqual(
        chunk.ids.slice(1, -1),
      );
    }
    const [first, second] = chunks;
    expect(first?.ids.length).toBe(MAX_PIECES + 2);
    // The second window starts 32 words before the first ended.
    expect(second?.ids[1]).toBe(id(MAX_PIECES - 32));
    expect(chunks.at(-1)?.end).toBe(source.length);
  });

  it("never splits a word's pieces between windows", () => {
    const source = `${text(253)} longerest w1`;
    const [first, second] = Chunks.of(source, tokenizer);
    expect(first?.ids.length).toBe(255);
    expect(source.slice(first?.start, first?.end).endsWith("w252")).toBe(true);
    expect(source.slice(second?.start, second?.end)).toContain("longerest w1");
  });

  it("moves forward when one word fills the overlap", () => {
    const chunks = Chunks.of(text(10), tokenizer, 4, 8);
    expect(chunks.map((chunk) => chunk.ids.length - 2)).toEqual([
      4, 4, 4, 4, 4, 4, 4,
    ]);
    expect(chunks.at(-1)?.end).toBe(text(10).length);
  });
});

describe("Chunks.query", () => {
  it("reads a search as one passage, cut at the model's length", () => {
    expect(Chunks.query("w1 w2", tokenizer)).toEqual([2, id(1), id(2), 3]);
    expect(Chunks.query(text(400), tokenizer).length).toBe(MAX_PIECES + 2);
  });
});
