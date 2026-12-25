import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ContentIndex,
  CRAWLED_KEY,
  type ContentFilter,
  type ContentIndexWriter,
  type ContentWrite,
} from "./content-index";
import { ContentQuery } from "./content-query";

let directory = "";
let file = "";
let writer: ContentIndexWriter;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "nimbus-content-index-"));
  file = path.join(directory, "content-index.db");
  writer = ContentIndex.openWriter(file);
});

afterEach(() => {
  writer.close();
  rmSync(directory, { recursive: true, force: true });
});

let nextIno = 1;
const doc = (filePath: string, text: string): ContentWrite => ({
  path: filePath,
  dev: 1,
  ino: nextIno++,
  size: text.length,
  mtimeMs: 1000,
  extractor: 1,
  state: "text",
  text,
});

const everywhere: ContentFilter = { root: "", scope: { type: "all" } };

function search(typed: string, filter = everywhere, limit = 50, offset = 0) {
  const query = ContentQuery.parse(typed);
  const reader = ContentIndex.openReader(file);
  if (!query || !reader) throw new Error("No query or index");
  try {
    const found = reader.search(query, filter, limit, offset);
    return { paths: found.hits.map((hit) => hit.path), total: found.total };
  } finally {
    reader.close();
  }
}

describe("ContentIndex", () => {
  it("creates its file readable by its owner only", () => {
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("finds files having every word, best first, without case or accents", () => {
    writer.write([
      doc("Finance/Budget.docx", "The budget for the café, budget again."),
      doc(
        "Notes/one.txt",
        "A budget mention in passing among many other words.",
      ),
      doc("Notes/two.txt", "Nothing relevant here"),
    ]);
    expect(search("BUDGET cafe ")).toEqual({
      paths: ["Finance/Budget.docx"],
      total: 1,
    });
    expect(search("budget ")).toEqual({
      paths: ["Finance/Budget.docx", "Notes/one.txt"],
      total: 2,
    });
  });

  it("finds files having any of the words most files lack, and says which have any", () => {
    writer.write([
      doc("a.txt", "the rent and the rent again"),
      doc("b.txt", "the deposit"),
      doc("c.txt", "nothing here"),
      doc("d.txt", "the end"),
    ]);
    const query = ContentQuery.parse("rent deposit the ");
    const reader = ContentIndex.openReader(file);
    if (!query || !reader) throw new Error("No query or index");
    try {
      // "the" is in three of the four files: it tells nothing, so d.txt is not found by it.
      const found = reader.search(query, everywhere, 10, 0, "any");
      expect(found.total).toBe(2);
      expect(found.hits.map((hit) => hit.path).sort()).toEqual([
        "a.txt",
        "b.txt",
      ]);
      expect(reader.search(query, everywhere, 10, 0).total).toBe(0);
      const common = ContentQuery.parse("the ");
      if (!common) throw new Error("No query");
      expect(reader.search(common, everywhere, 10, 0, "any").total).toBe(3);
      const ids = ["b.txt", "c.txt"].map((each) => writer.get(each)?.id ?? 0);
      expect(reader.matching(query, ids)).toEqual(new Set([ids[0] ?? 0]));
      expect(reader.matching(query, [])).toEqual(new Set());
    } finally {
      reader.close();
    }
  });

  it("finds the word typed in any script, stored composed or decomposed", () => {
    const words = [
      "한국어",
      "がくせい",
      "データ",
      "हिन्दी",
      "தமிழ்",
      "ਪੰਜਾਬੀ",
      "новый",
      "ёлка",
      "ελληνικά",
      "résumé",
      "việt",
      "москва",
    ];
    writer.write(
      words.flatMap((word, index) => [
        doc(`${index}-nfc.txt`, word.normalize("NFC")),
        doc(`${index}-nfd.txt`, word.normalize("NFD")),
      ]),
    );
    const found = words.map((word) => [word, search(`${word} `).paths.sort()]);
    expect(found).toEqual(
      words.map((word, index) => [
        word,
        [`${index}-nfc.txt`, `${index}-nfd.txt`],
      ]),
    );
    expect(search("한국").paths.sort()).toEqual(["0-nfc.txt", "0-nfd.txt"]);
    expect(search("новый résumé ").paths).toEqual([]);
  });

  it("finds words typed in another width or without their usual accents", () => {
    writer.write([
      doc("plain.txt", "ABC finance"),
      doc("wide.txt", "ＡＢＣ"),
      doc("tree.txt", "елка"),
    ]);
    expect(search("ＡＢＣ ").paths.sort()).toEqual(["plain.txt", "wide.txt"]);
    expect(search("ﬁnance ").paths).toEqual(["plain.txt"]);
    expect(search("ёлка ").paths).toEqual(["tree.txt"]);
  });

  it("requires words that differ only by their voicing marks", () => {
    writer.write([doc("bus.txt", "バス"), doc("both.txt", "バス パス")]);
    expect(search("バス パス ").paths).toEqual(["both.txt"]);
  });

  it("leaves out common words stored with their accents", () => {
    writer.write([
      doc("a.txt", "новый договор"),
      doc("b.txt", "новый дом"),
      doc("c.txt", "ничего"),
    ]);
    const query = ContentQuery.parse("новый договор ");
    const reader = ContentIndex.openReader(file);
    if (!query || !reader) throw new Error("No query or index");
    try {
      const found = reader.search(query, everywhere, 10, 0, "any");
      expect(found.hits.map((hit) => hit.path)).toEqual(["a.txt"]);
    } finally {
      reader.close();
    }
  });

  it("matches words the last typed word begins", () => {
    writer.write([doc("a.txt", "deposited on Friday")]);
    expect(search("depos").paths).toEqual(["a.txt"]);
    expect(search("depos ").paths).toEqual([]);
  });

  it("searches and counts only inside the caller's grants and the root", () => {
    writer.write([
      doc("Sam/plan.txt", "deposit"),
      doc("Sam/Trips/plan.txt", "deposit"),
      doc("Sammy/plan.txt", "deposit"),
      doc("Alex/plan.txt", "deposit"),
      doc("Shared.txt", "deposit"),
    ]);
    const granted: ContentFilter = {
      root: "",
      scope: { type: "grants", paths: ["Sam", "Shared.txt"] },
    };
    expect(search("deposit ", granted)).toEqual({
      paths: ["Sam/plan.txt", "Sam/Trips/plan.txt", "Shared.txt"],
      total: 3,
    });
    expect(
      search("deposit ", { root: "Sam/Trips", scope: granted.scope }),
    ).toEqual({ paths: ["Sam/Trips/plan.txt"], total: 1 });
    expect(
      search("deposit ", { root: "", scope: { type: "grants", paths: [] } }),
    ).toEqual({ paths: [], total: 0 });
  });

  it("pages through matches by offset", () => {
    writer.write(
      Array.from({ length: 5 }, (_, index) => doc(`f${index}.txt`, "word")),
    );
    const first = search("word ", everywhere, 2, 0);
    const second = search("word ", everywhere, 2, 2);
    const third = search("word ", everywhere, 2, 4);
    expect(first.total).toBe(5);
    expect(
      new Set([...first.paths, ...second.paths, ...third.paths]).size,
    ).toBe(5);
    expect(search("word ", everywhere, 2, 6)).toEqual({ paths: [], total: 5 });
  });

  it("replaces a file's words when it is read again", () => {
    writer.write([doc("a.txt", "old words")]);
    writer.write([{ ...doc("a.txt", "new words"), mtimeMs: 2000 }]);
    expect(search("old ").paths).toEqual([]);
    expect(search("new ").paths).toEqual(["a.txt"]);
    expect(writer.get("a.txt")).toMatchObject({ mtimeMs: 2000, state: "text" });
  });

  it("keeps a failure without words, so the file is not read again until it changes", () => {
    writer.write([{ ...doc("locked.docx", ""), state: "encrypted" }]);
    expect(writer.get("locked.docx")).toMatchObject({ state: "encrypted" });
    expect(writer.paths()).toEqual(["locked.docx"]);
  });

  it("gives back a file's stored text by id, for embedding it", () => {
    writer.write([doc("a.txt", "Budget for Sam"), doc("b.txt", "")]);
    expect(writer.text(writer.get("a.txt")?.id ?? 0)).toBe("Budget for Sam");
    expect(writer.text(writer.get("b.txt")?.id ?? 0)).toBeNull();
    expect(writer.text(999)).toBeNull();
  });

  it("forgets a file, or a folder and everything in it", () => {
    writer.write([
      doc("Old/a.txt", "gone"),
      doc("Old/Deep/b.txt", "gone"),
      doc("Older.txt", "gone"),
    ]);
    expect(writer.remove(["Old"])).toBe(2);
    expect(search("gone ").paths).toEqual(["Older.txt"]);
    expect(writer.remove(["Older.txt", "Missing"])).toBe(1);
    expect(writer.paths()).toEqual([]);
  });

  it("moves a folder's files to a new path without reading them again", () => {
    writer.write([
      doc("Drafts/a.txt", "moved words"),
      doc("Drafts/Sub/b.txt", "moved words"),
      doc("Archive/a.txt", "replaced"),
    ]);
    expect(writer.relocate("Drafts", "Archive")).toBe(2);
    expect(writer.paths()).toEqual(["Archive/Sub/b.txt", "Archive/a.txt"]);
    expect([...search("moved ").paths].sort()).toEqual([
      "Archive/Sub/b.txt",
      "Archive/a.txt",
    ]);
    expect(search("replaced ").paths).toEqual([]);
  });

  it("finds a file by its device and inode, to follow a rename", () => {
    writer.write([{ ...doc("a.txt", "x"), dev: 7, ino: 42 }]);
    expect(writer.withIdentity(7, 42).map((each) => each.path)).toEqual([
      "a.txt",
    ]);
    expect(writer.withIdentity(8, 42)).toEqual([]);
  });

  it("cuts a snippet from the stored text, only for the file still at that path", () => {
    writer.write([doc("trip.txt", "Took the train to Lisbon at nine.")]);
    const reader = ContentIndex.openReader(file);
    const query = ContentQuery.parse("lisbon ");
    if (!reader || !query) throw new Error("No index or query");
    try {
      const [hit] = reader.search(query, everywhere, 1, 0).hits;
      if (!hit) throw new Error("No hit");
      expect(reader.snippet(hit.id, hit.path, query)).toEqual({
        text: "Took the train to Lisbon at nine.",
        ranges: [[18, 24]],
      });
      writer.relocate("trip.txt", "moved.txt");
      expect(reader.snippet(hit.id, hit.path, query)).toBeNull();
    } finally {
      reader.close();
    }
  });

  it("says whether the first crawl finished", () => {
    const reader = ContentIndex.openReader(file);
    if (!reader) throw new Error("No index");
    try {
      expect(reader.crawled()).toBe(false);
      writer.setMeta(CRAWLED_KEY, "1");
      expect(reader.crawled()).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("has no reader before the indexer creates the file", () => {
    expect(
      ContentIndex.openReader(path.join(directory, "missing.db")),
    ).toBeNull();
  });

  it("empties an index made by another schema version", () => {
    writer.write([doc("a.txt", "kept?")]);
    writer.setMeta("schema", "0");
    writer.close();
    writer = ContentIndex.openWriter(file);
    expect(writer.paths()).toEqual([]);
    expect(writer.meta("schema")).toBe("1");
  });
});
