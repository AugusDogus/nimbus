/**
 * A small XML reader for the machine-written parts of office packages. It keeps element names as
 * written (`a:t`, `text:p`), attributes and text, and nothing else: no DTDs, so no entities to
 * expand, and comments and processing instructions are skipped. Depth and size are bounded.
 */
export type XmlElement = {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
};
export type XmlNode = XmlElement | string;

export type XmlRead =
  | { type: "ready"; root: XmlElement }
  | { type: "too-large" }
  | { type: "damaged" };

export type XmlLimits = { depth: number; nodes: number };

export const XML_LIMITS: XmlLimits = { depth: 256, nodes: 2_000_000 };

const named: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function decode(text: string) {
  return text.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi,
    (entity, body: string) => {
      if (body.startsWith("#")) {
        const code =
          body[1] === "x" || body[1] === "X"
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return named[body] ?? entity;
    },
  );
}

const attributePattern = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function read(text: string, limits: XmlLimits = XML_LIMITS): XmlRead {
  const root: XmlElement = { name: "#document", attributes: {}, children: [] };
  const stack: XmlElement[] = [root];
  let nodes = 0;
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf("<", index);
    const parent = stack[stack.length - 1];
    if (parent === undefined) return { type: "damaged" };
    const end = open === -1 ? text.length : open;
    if (end > index) {
      const content = text.slice(index, end);
      if (stack.length > 1 && content.trim() !== "") {
        parent.children.push(decode(content));
        nodes += 1;
      }
    }
    if (open === -1) break;
    if (text.startsWith("<!--", open)) {
      const close = text.indexOf("-->", open + 4);
      if (close === -1) return { type: "damaged" };
      index = close + 3;
    } else if (text.startsWith("<![CDATA[", open)) {
      const close = text.indexOf("]]>", open + 9);
      if (close === -1) return { type: "damaged" };
      parent.children.push(text.slice(open + 9, close));
      nodes += 1;
      index = close + 3;
    } else if (text.startsWith("<?", open)) {
      const close = text.indexOf("?>", open + 2);
      if (close === -1) return { type: "damaged" };
      index = close + 2;
    } else if (text.startsWith("<!", open)) {
      // A DOCTYPE: skipped whole, with any entities it declares.
      const close = text.indexOf(">", open + 2);
      if (close === -1) return { type: "damaged" };
      index = close + 1;
    } else if (text[open + 1] === "/") {
      const close = text.indexOf(">", open + 2);
      if (close === -1) return { type: "damaged" };
      const name = text.slice(open + 2, close).trim();
      if (stack.length < 2 || parent.name !== name) return { type: "damaged" };
      stack.pop();
      index = close + 1;
    } else {
      const close = text.indexOf(">", open + 1);
      if (close === -1) return { type: "damaged" };
      const selfClosing = text[close - 1] === "/";
      const body = text.slice(open + 1, selfClosing ? close - 1 : close);
      const space = body.search(/\s/);
      const name = space === -1 ? body : body.slice(0, space);
      if (name === "") return { type: "damaged" };
      const attributes: Record<string, string> = {};
      if (space !== -1)
        for (const match of body.slice(space).matchAll(attributePattern)) {
          const [, key, , double, single] = match;
          if (key !== undefined)
            attributes[key] = decode(double ?? single ?? "");
        }
      const element: XmlElement = { name, attributes, children: [] };
      parent.children.push(element);
      nodes += 1;
      if (!selfClosing) {
        stack.push(element);
        if (stack.length > limits.depth + 1) return { type: "too-large" };
      }
      index = close + 1;
    }
    if (nodes > limits.nodes) return { type: "too-large" };
  }
  const first = root.children.find((child) => typeof child !== "string");
  if (stack.length !== 1 || first === undefined || typeof first === "string")
    return { type: "damaged" };
  return { type: "ready", root: first };
}

/** The element's descendants named `name`, in document order, not looking inside matches. */
function findAll(element: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement) => {
    for (const child of node.children)
      if (typeof child !== "string") {
        if (child.name === name) found.push(child);
        else visit(child);
      }
  };
  visit(element);
  return found;
}

function find(element: XmlElement, name: string): XmlElement | undefined {
  return findAll(element, name)[0];
}

/** All text inside `element`, in order. */
function textOf(element: XmlElement): string {
  return element.children
    .map((child) => (typeof child === "string" ? child : textOf(child)))
    .join("");
}

export const XmlTree = { read, find, findAll, textOf } as const;
