import { expect, test } from "bun:test";
import { ClashPrompts, type ClashPrompt } from "./clash-prompts";
import type { UploadClash } from "./upload-plan";

const clash = (name: string): UploadClash => ({
  name,
  kind: "file",
  existing: "file",
  files: 1,
});

/** Lets every settled promise run what waits on it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function dialog() {
  let shown: ClashPrompt | null = null;
  return {
    show: (prompt: ClashPrompt | null) => {
      shown = prompt;
    },
    name: () => shown?.clash.name ?? null,
    prompt: () => {
      if (!shown) throw new Error("No clash is shown.");
      return shown;
    },
  };
}

test("a second upload's clashes wait until the first's are all answered", async () => {
  const { show, name, prompt } = dialog();
  const decide = ClashPrompts.decider(show);
  const first = decide([clash("a.txt"), clash("b.txt")]);
  const second = decide([clash("c.txt")]);
  await settle();
  expect(name()).toBe("a.txt");
  prompt().resolve("replace", false);
  await settle();
  expect(name()).toBe("b.txt");
  prompt().resolve("skip", false);
  await settle();
  expect(name()).toBe("c.txt");
  prompt().resolve("keep-both", false);
  expect(await first).toEqual(
    new Map([
      ["a.txt", "replace"],
      ["b.txt", "skip"],
    ]),
  );
  expect(await second).toEqual(new Map([["c.txt", "keep-both"]]));
  expect(name()).toBeNull();
});

test("cancelling the first upload's clashes still asks about the second's", async () => {
  const { show, name, prompt } = dialog();
  const decide = ClashPrompts.decider(show);
  const first = decide([clash("a.txt")]);
  const second = decide([clash("b.txt")]);
  await settle();
  expect(name()).toBe("a.txt");
  prompt().cancel();
  expect(await first).toBeNull();
  await settle();
  expect(name()).toBe("b.txt");
  prompt().resolve("skip", false);
  expect(await second).toEqual(new Map([["b.txt", "skip"]]));
});
