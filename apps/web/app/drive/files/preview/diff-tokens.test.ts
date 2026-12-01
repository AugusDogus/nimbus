import { describe, expect, it } from "bun:test";
import { tokenizeDiff } from "./diff-tokens";
import { DELETED } from "./highlight-protocol";

describe("tokenizeDiff", () => {
  it("colors each line by what the patch does to it", () => {
    const patch = [
      "diff --git a/notes.txt b/notes.txt",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1,2 +1,2 @@",
      " kept",
      "-old line",
      "+new line",
    ].join("\n");
    const tokens = tokenizeDiff(patch);
    expect(tokens.map(([type]) => type)).toEqual([8, 8, 8, 1, 0, DELETED, 2]);
    expect(tokens.map(([, text]) => text).join("")).toBe(patch);
  });
});
