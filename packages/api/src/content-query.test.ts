import { describe, expect, it } from "bun:test";
import { ContentQuery, MAX_WORDS } from "./content-query";

const marked = (snippet: { text: string; ranges: [number, number][] }) =>
  snippet.ranges.map(([start, end]) => snippet.text.slice(start, end));

describe("ContentQuery.parse", () => {
  it("folds words, drops repeats and treats the last word as a beginning", () => {
    expect(ContentQuery.parse("Café  BUDGET café budg")).toEqual({
      words: [
        { folded: "cafe", typed: "café" },
        { folded: "budget", typed: "budget" },
        { folded: "budg", typed: "budg" },
      ],
      prefix: true,
    });
  });

  it("matches a finished or short last word whole", () => {
    expect(ContentQuery.parse("budget ")).toEqual({
      words: [{ folded: "budget", typed: "budget" }],
      prefix: false,
    });
    expect(ContentQuery.parse("budget, ")?.prefix).toBe(false);
    expect(ContentQuery.parse("to be")?.prefix).toBe(false);
  });

  it("keeps at most MAX_WORDS words, and then no beginning", () => {
    const query = ContentQuery.parse(
      Array.from({ length: MAX_WORDS + 2 }, (_, index) => `word${index}`).join(
        " ",
      ),
    );
    expect(query?.words).toHaveLength(MAX_WORDS);
    expect(query?.prefix).toBe(false);
  });

  it("finds no words in punctuation", () => {
    expect(ContentQuery.parse(`"*" -- ()`)).toBeNull();
  });
});

describe("ContentQuery.match", () => {
  it("quotes every word so nothing typed is an operator", () => {
    const query = ContentQuery.parse('NEAR OR "deposit" plan');
    expect(query && ContentQuery.match(query)).toBe(
      '"near" AND "or" AND "deposit" AND "plan"*',
    );
  });

  it("asks for any of the words, for ranking beside meaning", () => {
    const query = ContentQuery.parse('NEAR OR "deposit" plan');
    expect(query && ContentQuery.matchAny(query)).toBe(
      '"near" OR "or" OR "deposit" OR "plan"*',
    );
  });

  it("leaves out common words, unless all are, but never the word being typed", () => {
    const query = ContentQuery.parse("the rent for");
    if (!query) throw new Error("No query");
    expect(ContentQuery.matchAny(query, new Set(["the", "for"]))).toBe(
      '"rent" OR "for"*',
    );
    const done = ContentQuery.parse("the rent for ");
    if (!done) throw new Error("No query");
    expect(ContentQuery.matchAny(done, new Set(["the", "for"]))).toBe('"rent"');
    expect(ContentQuery.matchAny(done, new Set(["the", "rent", "for"]))).toBe(
      '"the" OR "rent" OR "for"',
    );
  });
});

describe("ContentQuery.snippet", () => {
  it("marks each match, accents and case aside", () => {
    const query = ContentQuery.parse("cafe receipt ");
    if (!query) throw new Error("No query");
    const snippet = ContentQuery.snippet(
      "Lunch at the Café, receipt attached.",
      query,
    );
    expect(snippet.text).toBe("Lunch at the Café, receipt attached.");
    expect(marked(snippet)).toEqual(["Café", "receipt"]);
  });

  it("starts a little before the first match, at a word, and cuts at a word", () => {
    const query = ContentQuery.parse("deposit ");
    if (!query) throw new Error("No query");
    const before = "word ".repeat(100);
    const after = " more".repeat(100);
    const snippet = ContentQuery.snippet(`${before}deposit${after}`, query);
    expect(snippet.text.startsWith("…word")).toBe(true);
    expect(snippet.text.endsWith("more…")).toBe(true);
    expect(snippet.text.length).toBeLessThanOrEqual(203);
    expect(marked(snippet)).toEqual(["deposit"]);
  });

  it("prefers a place where more of the words appear together", () => {
    const query = ContentQuery.parse("train lisbon ");
    if (!query) throw new Error("No query");
    const text = `The train was late. ${"filler ".repeat(80)}Took the train to Lisbon at nine.`;
    const snippet = ContentQuery.snippet(text, query);
    expect(snippet.text).toContain("train to Lisbon");
    expect(marked(snippet)).toEqual(["train", "Lisbon"]);
  });

  it("marks words the last word begins", () => {
    const query = ContentQuery.parse("budg");
    if (!query) throw new Error("No query");
    expect(
      marked(ContentQuery.snippet("Budgets and budget lines", query)),
    ).toEqual(["Budgets", "budget"]);
  });

  it("chooses the same place in text with accents, curly quotes and far apart words", () => {
    const query = ContentQuery.parse("cafe rent");
    if (!query) throw new Error("No query");
    const filler = "“filler” naïve words ".repeat(40);
    const text = `Rental first. ${filler}The CAFÉ’s rentals, décafé and cafes, “Café” rent. ${filler}`;
    const snippet = ContentQuery.snippet(text, query);
    expect(snippet.text).toContain("The CAFÉ’s rentals, décafé and cafes");
    expect(marked(snippet)).toEqual(["CAFÉ", "rentals", "Café", "rent"]);
    const apart = ContentQuery.snippet(`${filler}Café ${filler}rent`, query);
    expect(marked(apart)).toEqual(["Café"]);
  });

  it("squeezes whitespace and shows the beginning when nothing matches", () => {
    const query = ContentQuery.parse("absent ");
    if (!query) throw new Error("No query");
    expect(ContentQuery.snippet("Line one\n\n\tline two", query)).toEqual({
      text: "Line one line two",
      ranges: [],
    });
  });
});
