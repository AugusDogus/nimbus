import { describe, expect, it } from "bun:test";
import { ContentFusion, MEANING_FLOOR } from "./content-fusion";
import type { VectorHit } from "./content-vectors";

const file = (id: number) => ({ id, path: `file-${id}.txt` });
const near = (doc: number, similarity: number, start = 0): VectorHit => ({
  doc,
  path: `file-${doc}.txt`,
  start,
  end: start + 10,
  similarity,
});

describe("ContentFusion.nearestPerFile", () => {
  it("keeps each file's nearest passage, in order, as similar as the floor", () => {
    expect(
      ContentFusion.nearestPerFile([
        near(1, 0.8, 100),
        near(2, 0.7),
        near(1, 0.6, 0),
        near(3, MEANING_FLOOR - 0.01),
      ]),
    ).toEqual([
      {
        id: 1,
        path: "file-1.txt",
        passage: { start: 100, end: 110 },
        similarity: 0.8,
      },
      {
        id: 2,
        path: "file-2.txt",
        passage: { start: 0, end: 10 },
        similarity: 0.7,
      },
    ]);
  });
});

describe("ContentFusion.rank", () => {
  const meaning = (...ids: number[]) =>
    ContentFusion.nearestPerFile(ids.map((id) => near(id, 0.9)));

  it("ranks a file both lists found above files only one found", () => {
    const fused = ContentFusion.rank(
      [file(1), file(2), file(3)],
      meaning(4, 3),
    );
    expect(fused.map((hit) => hit.id)).toEqual([3, 1, 4, 2]);
    expect(fused.map((hit) => hit.match.type)).toEqual([
      "both",
      "words",
      "meaning",
      "words",
    ]);
    expect(fused[0]?.match).toEqual({
      type: "both",
      passage: { start: 0, end: 10 },
    });
  });

  it("scores by reciprocal rank with k = 60, breaking ties by id", () => {
    // Rank 1 in one list and rank 1 in the other tie: 1/61 each.
    expect(
      ContentFusion.rank([file(9)], meaning(2)).map((hit) => hit.id),
    ).toEqual([2, 9]);
    // Found 100th by words and 2nd by meaning (1/160 + 1/62) beats 1st by words alone (1/61).
    const words = Array.from({ length: 100 }, (_, n) => file(100 + n));
    const fused = ContentFusion.rank(
      [file(1), file(2), ...words.slice(2, 99), file(5)],
      meaning(2, 5),
    );
    expect(fused.slice(0, 3).map((hit) => hit.id)).toEqual([2, 5, 1]);
  });

  it("is each list alone when the other is empty", () => {
    expect(
      ContentFusion.rank([file(2), file(1)], []).map((hit) => hit.id),
    ).toEqual([2, 1]);
    expect(ContentFusion.rank([], meaning(5, 4)).map((hit) => hit.id)).toEqual([
      5, 4,
    ]);
  });
});
