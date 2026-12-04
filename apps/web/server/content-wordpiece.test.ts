import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SemanticAssets } from "@nimbus/api/semantic-assets";
import { WordPiece } from "./content-wordpiece";

const tiny = WordPiece.fromVocab(
  [
    "[PAD]",
    "[UNK]",
    "[CLS]",
    "[SEP]",
    "budget",
    "plan",
    "##s",
    "un",
    "##aff",
    "##able",
    ",",
    "!",
    "cafe",
    "日",
    "本",
  ].join("\n"),
);

const pieces = (text: string, tokenizer = tiny) =>
  tokenizer.words(text).flatMap((word) => word.ids);

describe("WordPiece", () => {
  it("numbers pieces by their line, and knows the markers", () => {
    expect(tiny).toMatchObject({ pad: 0, cls: 2, sep: 3 });
    expect(pieces("budget plans")).toEqual([4, 5, 6]);
  });

  it("cuts words into the longest pieces, and a word it cannot cut is unknown", () => {
    expect(pieces("unaffable")).toEqual([7, 8, 9]);
    expect(pieces("unknowable budget")).toEqual([1, 4]);
  });

  it("folds case and accents, and splits at punctuation and around ideographs", () => {
    expect(pieces("Café, BUDGET!")).toEqual([12, 10, 4, 11]);
    expect(pieces("日本")).toEqual([13, 14]);
  });

  it("keeps each word's span in the original text", () => {
    const text = "  Café,\u0000budget";
    expect(tiny.words(text)).toEqual([
      { start: 2, end: 6, ids: [12] },
      { start: 6, end: 7, ids: [10] },
      { start: 8, end: 14, ids: [4] },
    ]);
  });

  it("joins what a dropped control character separated, as upstream", () => {
    expect(tiny.words("bud\u0000get")).toEqual([
      { start: 0, end: 7, ids: [4] },
    ]);
  });

  it("says a search is familiar when most of its words are whole words it knows", () => {
    expect(tiny.familiar("Budget plan!")).toBe(true);
    // "plans" is two pieces here, so only one of two words is whole.
    expect(tiny.familiar("budget plans")).toBe(false);
    expect(tiny.familiar("budget unknowable")).toBe(false);
    expect(tiny.familiar("budget cafe zzz")).toBe(true);
    expect(tiny.familiar("unaffable")).toBe(false);
    expect(tiny.familiar("!!")).toBe(false);
  });

  it("refuses a vocabulary without BERT's markers", () => {
    expect(() => WordPiece.fromVocab("a\nb")).toThrow("[UNK]");
  });
});

const vocab = path.join(SemanticAssets.dir(), "model", "vocab.txt");

describe.skipIf(!existsSync(vocab))(
  "WordPiece with the model's vocabulary (run scripts/semantic-assets.sh)",
  () => {
    // Ids from Hugging Face's tokenizer (transformers.js 3.8.1) for the pinned revision.
    const expected: [string, number[]][] = [
      ["Hello, world!", [7592, 1010, 2088, 999]],
      [
        "Café déjà vu — naïve résumé",
        [7668, 2139, 3900, 24728, 1517, 15743, 13746],
      ],
      [
        "日本語のテキスト",
        [1864, 1876, 1950, 1671, 30239, 30227, 30233, 30240],
      ],
      ["don't stop", [2123, 1005, 1056, 2644]],
      ["unaffable", [14477, 20961, 3468]],
      ["a\u0000b\tc\u200bd", [11113, 3729]],
      ["1,234.56 USD", [1015, 1010, 22018, 1012, 5179, 13751]],
      ["🙂 smile", [100, 2868]],
      [`${"x".repeat(120)} end`, [100, 2203]],
      [
        "HTTPS://Example.COM/path?x=1",
        [
          16770, 1024, 1013, 1013, 2742, 1012, 4012, 1013, 4130, 1029, 1060,
          1027, 1015,
        ],
      ],
      [
        "Ελληνικά κείμενα",
        [
          1159, 29727, 29727, 24824, 16177, 18199, 29726, 14608, 1164, 29723,
          18199, 29728, 29723, 16177, 14608,
        ],
      ],
      ["straße Ǆemal ﬁne", [2358, 27807, 100, 1984, 2638]],
      ["été mañana", [3802, 2063, 24951, 2532]],
      ["  leading   spaces\n\nnew lines  ", [2877, 7258, 2047, 3210]],
      ["quarterly budget", [12174, 5166]],
      ["ⅷ ① x²", [100, 100, 1060, 10701]],
    ];
    const model = WordPiece.fromVocab(readFileSync(vocab, "utf8"));

    it("knows plain searches, not codes or made-up words", () => {
      for (const text of ["dog food", "quarterly budget report", "Sam's rent"])
        expect({ text, familiar: model.familiar(text) }).toEqual({
          text,
          familiar: true,
        });
      for (const text of ["quillbcadef", "report-3fa9b2c1", "absentfeedca"])
        expect({ text, familiar: model.familiar(text) }).toEqual({
          text,
          familiar: false,
        });
    });

    it("gives the ids Hugging Face's tokenizer gives", () => {
      for (const [text, ids] of expected)
        expect({ text, ids: pieces(text, model) }).toEqual({ text, ids });
    });
  },
);
