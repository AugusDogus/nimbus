/**
 * Markup drawn from a file, made inert for a sandboxed frame. The frame is the guarantee: it has
 * no `allow-scripts` and no `allow-same-origin`, and its own policy fetches nothing but images
 * held inline. Cleaning the markup as well keeps what the frame would refuse out of it, so a
 * gap in one never opens the other: no scripts, handlers, frames, forms or comments, no links
 * that leave the document, and no CSS that fetches anything.
 */
const HTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";
const MATHML = "http://www.w3.org/1998/Math/MathML";

const allowedTags: Record<string, ReadonlySet<string>> = {
  [HTML]: new Set([
    "a",
    "article",
    "b",
    "br",
    "caption",
    "col",
    "colgroup",
    "del",
    "div",
    "em",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "i",
    "img",
    "ins",
    "li",
    "ol",
    "p",
    "s",
    "section",
    "span",
    "strong",
    "style",
    "sub",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "wbr",
  ]),
  [SVG]: new Set([
    "circle",
    "ellipse",
    "g",
    "image",
    "line",
    "path",
    "polygon",
    "polyline",
    "rect",
    "svg",
  ]),
  [MATHML]: new Set([
    "math",
    "mfrac",
    "mi",
    "mn",
    "mo",
    "mover",
    "mroot",
    "mrow",
    "ms",
    "msqrt",
    "msub",
    "msubsup",
    "msup",
    "mtable",
    "mtd",
    "mtext",
    "mtr",
    "munder",
    "munderover",
  ]),
};

/** Removed with everything inside them, rather than replaced by their contents. */
const droppedTags = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "template",
  "noscript",
  "foreignobject",
  "textarea",
  "title",
]);

const allowedAttributes = new Set([
  "class",
  "colspan",
  "cx",
  "cy",
  "d",
  "dir",
  "fill",
  "height",
  "href",
  "id",
  "lang",
  "points",
  "preserveaspectratio",
  "r",
  "rowspan",
  "rx",
  "ry",
  "span",
  "src",
  "start",
  "stroke",
  "stroke-width",
  "style",
  "transform",
  "type",
  "viewbox",
  "width",
  "x",
  "x1",
  "x2",
  "y",
  "y1",
  "y2",
]);

/** An image held inline, which is all a document may show. */
const isInlineImage = (value: string) =>
  /^data:image\/(png|jpe?g|gif|webp|bmp|avif|svg\+xml)[;,]/i.test(value.trim());

/**
 * `text` without escapes outside its strings. An escape could spell `url(` or `@import` out of
 * sight of the rules below; inside a string, as in `content: "\\25CF"`, it spells only text.
 */
function unescapeOutsideStrings(text: string) {
  let out = "";
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (char === "\\") {
      if (quote !== null) {
        out += char + text.charAt(index + 1);
        index += 1;
      } else {
        const hex = /^[0-9a-f]{1,6}\s?/i.exec(text.slice(index + 1, index + 8));
        index += hex ? hex[0].length : 1;
      }
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    out += char;
  }
  return out;
}

const isSpace = (char: string) =>
  char === " " ||
  char === "\t" ||
  char === "\n" ||
  char === "\r" ||
  char === "\f";

/** `text` without `@import` rules, each up to its `;` or the end. */
function withoutImports(text: string) {
  const lower = text.toLowerCase();
  let out = "";
  let at = 0;
  for (let found = lower.indexOf("@import"); found !== -1;) {
    out += text.slice(at, found);
    const end = text.indexOf(";", found);
    at = end === -1 ? text.length : end + 1;
    found = lower.indexOf("@import", at);
  }
  return out + text.slice(at);
}

/**
 * `text` with each `url(...)` whose address `keep` refuses replaced by `none`. A cursor moves
 * past each one once: a quoted url ends at its quote followed by `)`, an unquoted one at the
 * first `)`, and one never closed runs to the end, as CSS reads it, and is removed.
 */
function withoutUrls(text: string, keep: (address: string) => boolean) {
  const lower = text.toLowerCase();
  let out = "";
  let at = 0;
  for (let found = lower.indexOf("url("); found !== -1;) {
    out += text.slice(at, found);
    let cursor = found + 4;
    while (cursor < text.length && isSpace(text.charAt(cursor))) cursor += 1;
    const quote = text.charAt(cursor);
    let value: string | null = null;
    let end = text.length;
    if (quote === '"' || quote === "'") {
      for (let close = text.indexOf(quote, cursor + 1); close !== -1;) {
        let after = close + 1;
        while (after < text.length && isSpace(text.charAt(after))) after += 1;
        if (text.charAt(after) === ")") {
          value = text.slice(cursor + 1, close);
          end = after + 1;
          break;
        }
        close = text.indexOf(quote, close + 1);
      }
    } else {
      const close = text.indexOf(")", cursor);
      if (close !== -1) {
        value = text.slice(cursor, close);
        end = close + 1;
      }
    }
    out += value !== null && keep(value) ? text.slice(found, end) : "none";
    at = end;
    found = lower.indexOf("url(", at);
  }
  return out + text.slice(at);
}

/** The longest CSS kept, in a style element or attribute; longer CSS is dropped whole. */
const MAX_CSS = 4 * 1024 * 1024;

/**
 * CSS with every `url()` other than an inline image (or what `keep` accepts), every `@import`
 * and every other image source removed. `<` is escaped, so a style element's text can never
 * end the element early. CSS longer than `MAX_CSS` is dropped whole.
 */
function cleanCss(
  text: string,
  keep: (address: string) => boolean = isInlineImage,
) {
  if (text.length > MAX_CSS) return "";
  return withoutUrls(withoutImports(unescapeOutsideStrings(text)), keep)
    .replace(/(?:-webkit-)?image-set\(|\bsrc\(/gi, "none(")
    .replace(/</g, "\\3c ");
}

function cleanAttributes(element: Element) {
  for (const attribute of [...element.attributes]) {
    const name = attribute.localName.toLowerCase();
    const value = attribute.value;
    const keep =
      allowedAttributes.has(name) &&
      (name === "src"
        ? isInlineImage(value)
        : name === "href"
          ? element.localName === "image"
            ? isInlineImage(value)
            : value.startsWith("#")
          : true);
    if (!keep) element.removeAttributeNode(attribute);
    else if (name === "style") attribute.value = cleanCss(value);
  }
}

/** Cleans `root`'s contents in place. */
function clean(root: Element) {
  const comments = root.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_COMMENT,
  );
  const found: Node[] = [];
  while (comments.nextNode()) found.push(comments.currentNode);
  for (const comment of found) comment.parentNode?.removeChild(comment);
  for (const element of [...root.querySelectorAll("*")]) {
    // Already gone with an element removed before it.
    if (!root.contains(element)) continue;
    const name = element.localName.toLowerCase();
    const allowed = allowedTags[element.namespaceURI ?? ""];
    const isHtmlStyle = name === "style" && element.namespaceURI === HTML;
    if (allowed === undefined || (droppedTags.has(name) && !isHtmlStyle)) {
      element.remove();
      continue;
    }
    if (!allowed.has(name)) {
      element.replaceWith(...[...element.childNodes]);
      continue;
    }
    cleanAttributes(element);
    // A picture from outside the document, its source removed, would show as an empty box.
    if (name === "img" && !element.hasAttribute("src")) {
      element.remove();
      continue;
    }
    if (isHtmlStyle) element.textContent = cleanCss(element.textContent ?? "");
  }
}

/**
 * The frame's document: `body`, cleaned, and `css`, the app's own. Its policy loads inline
 * images, and fonts from `fontOrigin`, the app's, and nothing else. Colours follow the frame's
 * owner, so the frame stays transparent in either theme.
 */
function page(body: string, css: string, fontOrigin: string) {
  const policy = `default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src ${fontOrigin}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="color-scheme" content="light dark"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css.replace(/</g, "\\3c ")}</style></head><body>${body}</body></html>`;
}

export const InertHtml = {
  clean,
  cleanCss,
  isInlineImage,
  page,
  MAX_CSS,
} as const;
