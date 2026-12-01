/**
 * JSON laid out one value per line, as `JSON.stringify(value, null, 2)` would, without parsing
 * it: a file cut off where the preview stopped loading lays out too, and only whitespace
 * changes. One pass over the text, so a megabyte source map takes milliseconds.
 */
export function layoutJson(text: string): string {
  const out: string[] = [];
  let depth = 0;
  const newline = () => out.push("\n", "  ".repeat(depth));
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
      out.push(text.slice(i, end));
      i = end;
      continue;
    }
    if (char === "{" || char === "[") {
      const close = char === "{" ? "}" : "]";
      if (peek(i + 1) === close) {
        out.push(char, close);
        i = text.indexOf(close, i + 1) + 1;
        continue;
      }
      out.push(char);
      depth++;
      newline();
    } else if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
      newline();
      out.push(char);
    } else if (char === ",") {
      out.push(char);
      newline();
    } else if (char === ":") out.push(": ");
    else if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r")
      out.push(char);
    i++;
  }
  return out.join("");
}
