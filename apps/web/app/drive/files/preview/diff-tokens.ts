import { DELETED } from "./highlight-protocol";

/** Sugar High's token type ids for the colors a patch borrows. */
const KEYWORD = 1;
const STRING = 2;
const COMMENT = 8;

/**
 * A patch as one token per line, colored by what the patch does to it: added lines like strings,
 * removed lines as deletions, hunk headers like keywords and file headers like comments.
 * Context lines stay plain.
 */
export const tokenizeDiff = (code: string) =>
  code.split(/(?<=\n)/).map((line): [number, string] => {
    if (/^(diff |index |--- |\+\+\+ )/.test(line)) return [COMMENT, line];
    if (line.startsWith("@@")) return [KEYWORD, line];
    if (line.startsWith("+")) return [STRING, line];
    if (line.startsWith("-")) return [DELETED, line];
    return [0, line];
  });
