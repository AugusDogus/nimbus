import type { ClashChoice, UploadClash } from "./upload-plan";

/** A clash waiting for the user's decision. Resolving with `all` applies the choice to every remaining clash. */
export type ClashPrompt = {
  clash: UploadClash;
  remaining: number;
  resolve: (choice: ClashChoice, all: boolean) => void;
  cancel: () => void;
};

/** Ask about each clash in turn, unless the user applies one choice to the rest. */
async function ask(
  clashes: readonly UploadClash[],
  show: (prompt: ClashPrompt | null) => void,
) {
  const choices = new Map<string, ClashChoice>();
  for (let index = 0; index < clashes.length; index++) {
    const clash = clashes[index];
    if (!clash) continue;
    const answer = await new Promise<{
      choice: ClashChoice;
      all: boolean;
    } | null>((resolve) =>
      show({
        clash,
        remaining: clashes.length - index - 1,
        resolve: (choice, all) => resolve({ choice, all }),
        cancel: () => resolve(null),
      }),
    );
    if (!answer) {
      show(null);
      return null;
    }
    choices.set(clash.name, answer.choice);
    if (answer.all)
      for (const rest of clashes.slice(index + 1))
        choices.set(
          rest.name,
          answer.choice === "replace" && rest.kind !== rest.existing
            ? "keep-both"
            : answer.choice,
        );
    if (answer.all) break;
  }
  show(null);
  return choices;
}

export const ClashPrompts = {
  /**
   * Decides uploads' clashes through `show`, which holds one prompt at a time. Resolves to the
   * choice for each name, or null when the user cancels. Uploads that overlap are asked about one
   * after another, so a later one never replaces a prompt still waiting for its answer.
   */
  decider(show: (prompt: ClashPrompt | null) => void) {
    let last: Promise<unknown> = Promise.resolve();
    return (clashes: readonly UploadClash[]) => {
      const turn = last.then(() => ask(clashes, show));
      last = turn.catch(() => undefined);
      return turn;
    };
  },
} as const;
