import { describe, expect, it } from "bun:test";
import path from "node:path";
import { SemanticAssets } from "@nimbus/api/semantic-assets";
import { ContentEmbedder } from "./content-embedder";

const dot = (a: Float32Array, b: Float32Array) =>
  a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);

describe("ContentEmbedder", () => {
  it("kills a process past its deadline, refuses a wrong reply, and embeds the next query in a new one", async () => {
    const embedder = ContentEmbedder.create({
      model: { onnx: "unused", vocab: "unused", id: "test" },
      threads: 1,
      priority: "low",
      script: path.join(
        import.meta.dir,
        "content-embed-misbehaving.child-testing.ts",
      ),
    });
    try {
      const first = await embedder.query("budget", 5_000);
      if (first.type !== "done") throw new Error("No first answer");
      expect(await embedder.query("hang", 300)).toMatchObject({
        type: "timeout",
      });
      const after = await embedder.query("budget", 5_000);
      if (after.type !== "done") throw new Error("No answer after a timeout");
      expect(after.value[0]).not.toBe(first.value[0]);
      expect(await embedder.query("short", 5_000)).toMatchObject({
        type: "failed",
      });
      const replacement = await embedder.query("budget", 5_000);
      if (replacement.type !== "done") throw new Error(replacement.message);
      expect(replacement.value[0]).not.toBe(after.value[0]);
      expect(await embedder.query("crash", 5_000)).toMatchObject({
        type: "failed",
      });
      expect(await embedder.query("budget", 5_000)).toMatchObject({
        type: "done",
      });
    } finally {
      embedder.close();
    }
  });
});

const model = SemanticAssets.model();

describe.skipIf(model === null)(
  "ContentEmbedder with the model (run scripts/semantic-assets.sh)",
  () => {
    it("embeds files' passages and searches as unit vectors, near when they mean the same", async () => {
      if (!model) return;
      const embedder = ContentEmbedder.create({
        model,
        threads: 1,
        priority: "low",
      });
      try {
        const long = Array.from(
          { length: 400 },
          (_, n) => `Sentence ${n} of a long report.`,
        ).join(" ");
        const files = await embedder.documents(
          [
            { id: 1, text: "The quarterly budget is over by ten percent." },
            { id: 2, text: "Our cat sleeps on the sofa all afternoon." },
            { id: 3, text: "" },
            { id: 4, text: long },
          ],
          60_000,
        );
        if (files.type !== "done") throw new Error(files.message);
        const [budget, cat, empty, report] = files.value;
        expect(empty?.chunks).toEqual([]);
        expect(report?.chunks.length).toBeGreaterThan(1);
        expect(report?.chunks.at(-1)?.end).toBe(long.length);
        const search = await embedder.query(
          "spending plan for the year",
          60_000,
        );
        if (search.type !== "done") throw new Error(search.message);
        const vector = (passages: typeof budget) =>
          passages?.chunks[0]?.vector ?? new Float32Array();
        expect(dot(search.value, search.value)).toBeCloseTo(1, 4);
        expect(dot(vector(budget), vector(budget))).toBeCloseTo(1, 4);
        expect(dot(search.value, vector(budget))).toBeGreaterThan(
          dot(search.value, vector(cat)) + 0.2,
        );
        // The first values of Hugging Face's all-MiniLM-L6-v2 (uint8) for the same words.
        const known = await embedder.query("quarterly budget", 60_000);
        if (known.type !== "done") throw new Error(known.message);
        [0.010338, 0.05519, -0.046293].forEach((value, index) =>
          expect(known.value[index]).toBeCloseTo(value, 4),
        );
      } finally {
        embedder.close();
      }
    }, 120_000);
  },
);
