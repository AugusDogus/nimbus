/**
 * The part of the app's stylesheet that a served placeholder needs to draw. A files or settings
 * page carries it inline, so the placeholder paints as soon as the page arrives, while the whole
 * stylesheet loads alongside the app's code (see AppShell).
 *
 * It keeps every rule that can apply to the placeholder's markup on a page at rest: rules whose
 * classes, attributes and elements all occur in it, without hover, focus or active states, since
 * a placeholder takes no input. Of the custom properties, font faces and animations it keeps the
 * ones those rules use. The result draws the placeholder as the whole stylesheet does, so nothing
 * moves when that arrives. It reads the minified CSS the build writes, not CSS in general: no
 * nesting beyond what the build emits, and selectors it cannot judge are kept.
 */
export type CriticalCss = {
  /** The CSS that `markup`, the placeholder in a page's root, needs to draw. */
  for(markup: string): string;
};

type Node =
  /** A statement such as `@layer a, b;`. */
  | { kind: "statement"; text: string }
  /** A conditional or layer block holding rules, such as `@media (...) { ... }`. */
  | { kind: "group"; prelude: string; children: Node[] }
  /** A style rule or another at-rule with a body, kept whole, such as `@font-face`. */
  | { kind: "rule"; prelude: string; body: string };

/** At-rules whose bodies hold rules, which are judged one by one. */
const groupRule = /^@(media|supports|layer|container|starting-style)\b/;
/** States a placeholder never has: it is inert and has no pointer over or focus in it. */
const interactive = new Set([
  "hover",
  "focus",
  "focus-visible",
  "focus-within",
  "active",
]);
/** Functional pseudo-classes whose arguments are selectors, one of which must match. */
const selectorArguments = new Set(["is", "where", "has", "matches"]);

/** The index after the quoted string starting at `start`. */
function skipString(text: string, start: number) {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length && text[index] !== quote)
    index += text[index] === "\\" ? 2 : 1;
  return index + 1;
}

/** The index after the block whose `{` is at `start`. */
function skipBlock(text: string, start: number) {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '"' || char === "'") index = skipString(text, index) - 1;
    else if (char === "\\") index++;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index + 1;
  }
  return text.length;
}

function parse(text: string, from = 0): { nodes: Node[]; end: number } {
  const nodes: Node[] = [];
  let start = from;
  let index = from;
  while (index < text.length) {
    const char = text[index];
    if (char === "/" && text[index + 1] === "*") {
      const close = text.indexOf("*/", index + 2);
      index = close === -1 ? text.length : close + 2;
      start = index;
    } else if (char === '"' || char === "'") index = skipString(text, index);
    else if (char === "\\") index += 2;
    else if (char === ";") {
      const statement = text.slice(start, index + 1).trim();
      if (statement !== ";") nodes.push({ kind: "statement", text: statement });
      start = ++index;
    } else if (char === "}") return { nodes, end: index + 1 };
    else if (char === "{") {
      const prelude = text.slice(start, index).trim();
      if (groupRule.test(prelude)) {
        const inner = parse(text, index + 1);
        nodes.push({ kind: "group", prelude, children: inner.nodes });
        index = inner.end;
      } else {
        const end = skipBlock(text, index);
        nodes.push({
          kind: "rule",
          prelude,
          body: text.slice(index + 1, end - 1),
        });
        index = end;
      }
      start = index;
    } else index++;
  }
  return { nodes, end: index };
}

/** `text` split at top-level occurrences of `separator`, outside strings and brackets. */
function splitTop(text: string, separator: string) {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"' || char === "'") index = skipString(text, index) - 1;
    else if (char === "\\") index++;
    else if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** What a placeholder's markup holds, for judging selectors against it. */
type Markup = {
  classes: Set<string>;
  elements: Set<string>;
  /** Attribute names, and `name=value` for each value. */
  attributes: Set<string>;
};

const entities: Record<string, string> = {
  amp: "&",
  quot: '"',
  "#39": "'",
  "#x27": "'",
  lt: "<",
  gt: ">",
};
const decode = (value: string) =>
  value.replace(
    /&(amp|quot|#39|#x27|lt|gt);/g,
    (_, name: string) => entities[name] ?? "",
  );

/**
 * The classes, elements and attributes in `markup`, with those of the page around it: the root
 * element's theme class, and the body's.
 */
function markupOf(markup: string): Markup {
  const classes = new Set(["light", "dark", "antialiased"]);
  const elements = new Set(["html", "head", "body"]);
  const attributes = new Set(["class", "lang", "lang=en", "style"]);
  for (const tag of markup.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)) {
    elements.add((tag[1] ?? "").toLowerCase());
    for (const attribute of (tag[2] ?? "").matchAll(
      /([^\s"'=/>]+)(?:="([^"]*)")?/g,
    )) {
      const name = (attribute[1] ?? "").toLowerCase();
      const value = attribute[2];
      attributes.add(name);
      if (value === undefined) continue;
      const text = decode(value);
      attributes.add(`${name}=${text}`);
      if (name === "class")
        for (const item of text.split(/\s+/)) if (item) classes.add(item);
    }
  }
  return { classes, elements, attributes };
}

const identifier = /^-?(?:\\.|[\w -￿-])+/;
const unescape = (name: string) => name.replace(/\\(.)/g, "$1");

/** Whether `selector`, one selector without commas, can match something in `markup`. */
function complexFits(selector: string, markup: Markup): boolean {
  let index = 0;
  const read = () => {
    const match = identifier.exec(selector.slice(index));
    const text = match?.[0] ?? "";
    index += text.length;
    return text;
  };
  while (index < selector.length) {
    const char = selector[index] ?? "";
    if (char === ".") {
      index++;
      if (!markup.classes.has(unescape(read()))) return false;
    } else if (char === "#") {
      index++;
      if (!markup.attributes.has(`id=${unescape(read())}`)) return false;
    } else if (char === "[") {
      let end = index + 1;
      while (end < selector.length && selector[end] !== "]")
        end =
          selector[end] === '"' || selector[end] === "'"
            ? skipString(selector, end)
            : end + (selector[end] === "\\" ? 2 : 1);
      const [, name = "", operator, double, single, bare] =
        /^\s*([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?/.exec(
          selector.slice(index + 1, end),
        ) ?? [];
      const value = double ?? single ?? unescape(bare ?? "");
      if (!markup.attributes.has(name.toLowerCase())) return false;
      if (
        operator === "=" &&
        !markup.attributes.has(`${name.toLowerCase()}=${value}`)
      )
        return false;
      index = end + 1;
    } else if (char === ":") {
      index += selector[index + 1] === ":" ? 2 : 1;
      const name = read().toLowerCase();
      if (interactive.has(name)) return false;
      if (selector[index] !== "(") continue;
      const close = skipParens(selector, index);
      const inner = selector.slice(index + 1, close - 1);
      index = close;
      if (selectorArguments.has(name) && !fits(inner, markup)) return false;
    } else if (/[a-zA-Z]/.test(char)) {
      if (!markup.elements.has(read().toLowerCase())) return false;
    } else index++;
  }
  return true;
}

/** The index after the parenthesised arguments starting at `start`. */
function skipParens(text: string, start: number) {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '"' || char === "'") index = skipString(text, index) - 1;
    else if (char === "\\") index++;
    else if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return index + 1;
  }
  return text.length;
}

/** Whether any selector in `list` can match something in `markup`. */
const fits = (list: string, markup: Markup) =>
  splitTop(list, ",").some((selector) => complexFits(selector.trim(), markup));

/** `nodes` without the style rules and selectors that cannot apply to `markup`. */
function select(nodes: Node[], markup: Markup): Node[] {
  return nodes.flatMap((node): Node[] => {
    if (node.kind === "statement") return [node];
    if (node.kind === "group") {
      if (/\(\s*hover\s*:\s*hover\s*\)/.test(node.prelude)) return [];
      const children = select(node.children, markup);
      // Empty layers stay, so the layers keep their order.
      return children.length > 0 || node.prelude.startsWith("@layer")
        ? [{ ...node, children }]
        : [];
    }
    if (node.prelude.startsWith("@")) return [node];
    const selectors = splitTop(node.prelude, ",").filter((selector) =>
      complexFits(selector.trim(), markup),
    );
    return selectors.length > 0
      ? [{ ...node, prelude: selectors.join(",") }]
      : [];
  });
}

const atRule = (node: Node, name: string) =>
  node.kind === "rule" && node.prelude.startsWith(`@${name}`);

/** Each declaration in a rule's body as `[property, value]`. */
const declarations = (body: string) =>
  splitTop(body, ";").flatMap((declaration) => {
    const colon = declaration.indexOf(":");
    return colon === -1
      ? []
      : [
          [
            declaration.slice(0, colon).trim(),
            declaration.slice(colon + 1),
          ] as const,
        ];
  });

const variablesIn = (text: string) =>
  [...text.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1] ?? "");

function* rules(nodes: Node[]): Generator<Node & { kind: "rule" }> {
  for (const node of nodes)
    if (node.kind === "group") yield* rules(node.children);
    else if (node.kind === "rule") yield node;
}

/**
 * `nodes` keeping only the custom properties, `@property` rules, font faces and animations that
 * the rest of them, or the inline styles in `markup`, use.
 */
function prune(nodes: Node[], markup: string): Node[] {
  const styles = [...rules(nodes)].filter(
    (node) => !node.prelude.startsWith("@"),
  );
  const used = new Set<string>(variablesIn(markup));
  const custom = new Map<string, string[]>();
  for (const rule of styles)
    for (const [property, value] of declarations(rule.body))
      if (property.startsWith("--"))
        custom.set(property, [...(custom.get(property) ?? []), value]);
      else for (const name of variablesIn(value)) used.add(name);
  // Bodies with nested rules, such as a variant's `@media` inside a rule, count in full.
  for (const rule of styles)
    if (rule.body.includes("{"))
      for (const name of variablesIn(rule.body)) used.add(name);
  for (const queue = [...used]; queue.length > 0;)
    for (const value of custom.get(queue.pop() ?? "") ?? [])
      for (const name of variablesIn(value))
        if (!used.has(name)) {
          used.add(name);
          queue.push(name);
        }
  const keptValues = (body: string) =>
    declarations(body)
      .filter(([property]) => !property.startsWith("--") || used.has(property))
      .map(([property, value]) => `${property}:${value}`)
      .join(";");
  const text = styles.map((rule) => keptValues(rule.body)).join(";");
  // Every word of the kept declarations: an animation's name may come through a property, as
  // in `animation: var(--animate-pulse)`.
  const words = new Set(text.split(/[\s:;,()]+/));
  const strip = (list: Node[]): Node[] =>
    list.flatMap((node): Node[] => {
      if (node.kind === "statement") return [node];
      if (node.kind === "group") {
        const children = strip(node.children);
        return children.length > 0 || node.prelude.startsWith("@layer")
          ? [{ ...node, children }]
          : [];
      }
      if (atRule(node, "property"))
        return used.has(node.prelude.slice("@property".length).trim())
          ? [node]
          : [];
      if (atRule(node, "keyframes"))
        return words.has(node.prelude.slice("@keyframes".length).trim())
          ? [node]
          : [];
      if (atRule(node, "font-face")) {
        const family =
          /font-family:\s*([^;]+)/.exec(node.body)?.[1]?.trim() ?? "";
        return text.includes(family.replace(/^["']|["']$/g, "")) ? [node] : [];
      }
      if (node.prelude.startsWith("@") || node.body.includes("{"))
        return [node];
      const body = keptValues(node.body);
      return body === "" ? [] : [{ ...node, body }];
    });
  return strip(nodes);
}

const serialize = (nodes: Node[]): string =>
  nodes
    .map((node) =>
      node.kind === "statement"
        ? node.text
        : node.kind === "group"
          ? `${node.prelude}{${serialize(node.children)}}`
          : `${node.prelude}{${node.body}}`,
    )
    .join("");

/** Results by markup. Few placeholders occur (see PageSkeleton); this is bounded all the same. */
const limit = 256;

export const CriticalCss = {
  /** The critical part of `css`, the app's whole stylesheet, for each placeholder. */
  parse(css: string): CriticalCss {
    const { nodes } = parse(css);
    const results = new Map<string, string>();
    return {
      for(markup) {
        const hit = results.get(markup);
        if (hit !== undefined) return hit;
        const result = serialize(
          prune(select(nodes, markupOf(markup)), markup),
        );
        if (results.size >= limit) results.clear();
        results.set(markup, result);
        return result;
      },
    };
  },
} as const;
