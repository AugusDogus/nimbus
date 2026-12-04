import { describe, expect, it } from "bun:test";
import type { Embedded } from "./content-embedder";
import { createQueryVectors } from "./content-query-vectors";

const vector = (value: number) => new Float32Array([value]);

describe("createQueryVectors", () => {
  it("embeds a search once, and keeps its vector for the next page", async () => {
    const asked: string[] = [];
    const vectors = createQueryVectors({
      embed: async (text) => {
        asked.push(text);
        return { type: "done", value: vector(asked.length) };
      },
    });
    expect(await vectors.vector(" rent due ", Date.now())).toEqual(vector(1));
    expect(await vectors.vector("rent due", Date.now())).toEqual(vector(1));
    expect(asked).toEqual(["rent due"]);
  });

  it("goes on without a vector past the budget, and keeps the late one for later", async () => {
    const answer = Promise.withResolvers<Embedded<Float32Array>>();
    const vectors = createQueryVectors({
      embed: () => answer.promise,
      budgetMs: 30,
    });
    const arrived = Date.now();
    vectors.start("rent");
    expect(await vectors.vector("rent", arrived)).toBeNull();
    expect(Date.now() - arrived).toBeLessThan(500);
    answer.resolve({ type: "done", value: vector(7) });
    await answer.promise;
    expect(await vectors.vector("rent", Date.now())).toEqual(vector(7));
  });

  it("does not wait at all once the budget has gone by in the queue", async () => {
    const vectors = createQueryVectors({
      embed: () => new Promise<Embedded<Float32Array>>(() => {}),
      budgetMs: 30,
    });
    expect(await vectors.vector("rent", Date.now() - 1_000)).toBeNull();
  });

  it("rests after a failure instead of embedding every search", async () => {
    let clock = 0;
    const asked: string[] = [];
    const failures: string[] = [];
    const vectors = createQueryVectors({
      embed: async (text) => {
        asked.push(text);
        return text === "broken"
          ? { type: "failed", message: "no model" }
          : { type: "done", value: vector(1) };
      },
      restMs: 1_000,
      now: () => clock,
      failed: (message) => failures.push(message),
    });
    expect(await vectors.vector("broken", clock)).toBeNull();
    expect(await vectors.vector("rent", clock)).toBeNull();
    expect(asked).toEqual(["broken"]);
    expect(failures).toEqual(["no model"]);
    clock = 1_000;
    expect(await vectors.vector("rent", clock)).toEqual(vector(1));
  });

  it("forgets the oldest vectors past its size", async () => {
    const asked: string[] = [];
    const vectors = createQueryVectors({
      embed: async (text) => {
        asked.push(text);
        return { type: "done", value: vector(1) };
      },
      cacheSize: 2,
    });
    for (const text of ["a", "b", "a", "c", "a", "b"])
      await vectors.vector(text, Date.now());
    expect(asked).toEqual(["a", "b", "c", "b"]);
  });
});
