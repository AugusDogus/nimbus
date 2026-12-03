/**
 * How deep lines are indented, and how much longer than the text a layout may grow. Deeper
 * values line up with the deepest indent, so each line costs at most `depth` indents; a layout
 * past `growth` times the text (plus `slack`) gives back the text as it was.
 */
export const JSON_LAYOUT_LIMITS = {
  depth: 64,
  growth: 8,
  slack: 1024 * 1024,
} as const;

/**
 * JSON laid out one value per line, as `JSON.stringify(value, null, 2)` would, without parsing
 * it: a file cut off where the preview stopped loading lays out too, and only whitespace
 * changes. One pass over the text, so a megabyte source map takes milliseconds.
 */
export function layoutJson(text: string): string {
  const out: string[] = [];
  const limit =
    text.length * JSON_LAYOUT_LIMITS.growth + JSON_LAYOUT_LIMITS.slack;
  let length = 0;
  const indents = Array.from(
    { length: JSON_LAYOUT_LIMITS.depth + 1 },
    (_, depth) => "\n" + "  ".repeat(depth),
  );
  let depth = 0;
  const push = (piece: string) => {
    out.push(piece);
    length += piece.length;
  };
  const newline = () =>
    push(indents[Math.min(depth, JSON_LAYOUT_LIMITS.depth)] ?? "\n");
  /** The next character that is not whitespace, at or after `from`. */
  const peek = (from: number) => {
    for (let i = from; i < text.length; i++) {
      const char = text[i];
      if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r")
        return char;
    }
    return "";
  };
  let i = 0;
  while (i < text.length) {
    if (length > limit) return text;
    const char = text[i];
    if (char === '"') {
      // A string runs to the next quote no backslash escapes.
      let end = i + 1;
      for (;;) {
        end = text.indexOf('"', end);
        if (end < 0) {
          end = text.length;
          break;
        }
        let slashes = 0;
        while (text[end - 1 - slashes] === "\\") slashes++;
        if (slashes % 2 === 0) {
          end++;
          break;
        }
        end++;
      }
      push(text.slice(i, end));
      i = end;
      continue;
    }
    if (char === "{" || char === "[") {
      const close = char === "{" ? "}" : "]";
      if (peek(i + 1) === close) {
        push(char + close);
        i = text.indexOf(close, i + 1) + 1;
        continue;
      }
      push(char);
      depth++;
      newline();
    } else if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
      newline();
      push(char);
    } else if (char === ",") {
      push(char);
      newline();
    } else if (char === ":") push(": ");
    else if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r")
      push(char);
    i++;
  }
  return length > limit ? text : out.join("");
}
