/**
 * A book's own documents, made inert before the reader shows them. Book markup is untrusted and
 * shows to anyone a link reaches, so three things keep it inert, each enough on its own for
 * scripts: the reader's frames have no `allow-scripts` (see patches/foliate-js@1.0.1.patch),
 * each document gets the policy below, which runs nothing and fetches nothing from a network,
 * and the markup loses what could run, submit, navigate or fetch: scripts, handlers, forms,
 * nested frames, `<base>`, `http-equiv` metas and every address that leaves the book. Links out
 * of the book stay as text, with their address kept in `data-book-href`, never followed.
 */
import { InertHtml } from "./inert-html";

const XHTML = "http://www.w3.org/1999/xhtml";

/**
 * Pictures, styles, fonts and media only from the book itself: the reader hands each document
 * its resources as `blob:` addresses. No scripts, frames, forms or other network requests.
 */
const policy = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline' blob:",
  "img-src blob: data:",
  "font-src blob: data:",
  "media-src blob: data:",
  "object-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Elements removed with what they hold. */
const removed = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "portal",
  "base",
  // SVG animation can set an attribute, such as a link's address, after cleaning.
  "set",
  "animate",
  "animatemotion",
  "animatetransform",
  "discard",
]);

/** Elements whose contents stay, without the element: a form's text still reads. */
const unwrapped = new Set(["form"]);

/** Attributes that send, open or navigate, whatever their value. */
const droppedAttributes = new Set([
  "srcset",
  "imagesrcset",
  "ping",
  "target",
  "action",
  "formaction",
  "download",
  "http-equiv",
]);

/** Attributes holding an address the document loads. */
const loadedAddresses = new Set(["src", "poster", "data", "background"]);

const scheme = /^\s*[a-z][a-z0-9+.-]*:/i;
/** Addresses the reader made for the book's own resources. */
const local = /^\s*(?:blob:|data:)/i;

/** The book's CSS, keeping only addresses of its own resources. */
const cleanCss = (text: string) =>
  InertHtml.cleanCss(text, (address) => local.test(address.trim()));

function cleanElement(element: Element) {
  const name = element.localName.toLowerCase();
  if (
    removed.has(name) ||
    (name === "meta" && element.hasAttribute("http-equiv")) ||
    (name === "link" &&
      !local.test(element.getAttribute("href") ?? "") &&
      element.getAttribute("href") !== null)
  ) {
    element.remove();
    return;
  }
  for (const attribute of [...element.attributes]) {
    const attributeName = attribute.localName.toLowerCase();
    const value = attribute.value;
    if (attributeName.startsWith("on") || droppedAttributes.has(attributeName))
      element.removeAttributeNode(attribute);
    else if (attributeName === "style") attribute.value = cleanCss(value);
    else if (loadedAddresses.has(attributeName)) {
      if (!local.test(value)) element.removeAttributeNode(attribute);
    } else if (attributeName === "href") {
      // A link within the book stays a link; one out of it stays as text.
      const isLink = name === "a" || name === "area";
      if (local.test(value) || value.trim().startsWith("#")) continue;
      if (isLink && !scheme.test(value)) continue;
      if (isLink) element.setAttribute("data-book-href", value);
      element.removeAttributeNode(attribute);
    }
  }
  if (name === "style")
    element.textContent = cleanCss(element.textContent ?? "");
  if (unwrapped.has(name)) element.replaceWith(...element.childNodes);
}

/** A document that shows nothing, for markup that would not parse. */
const empty = (type: string) =>
  type === "text/html"
    ? `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body></body></html>`
    : `<html xmlns="${XHTML}"><head><meta http-equiv="Content-Security-Policy" content="${policy}"/></head><body/></html>`;

/**
 * `source`, a document of media type `type` (XHTML, HTML or SVG) as the reader prepared it,
 * cleaned and serialized. XHTML and HTML documents get the policy as their first element.
 */
function clean(source: string, type: string) {
  const parsed = new DOMParser().parseFromString(
    source,
    type === "text/html" || type === "image/svg+xml"
      ? type
      : "application/xhtml+xml",
  );
  if (parsed.querySelector("parsererror") || !parsed.documentElement)
    return type === "image/svg+xml"
      ? "<svg xmlns='http://www.w3.org/2000/svg'/>"
      : empty(type);
  // Processing instructions can name style sheets from anywhere.
  for (const node of [...parsed.childNodes])
    if (node.nodeType === Node.PROCESSING_INSTRUCTION_NODE) node.remove();
  for (const element of [...parsed.getElementsByTagName("*")])
    if (element.isConnected) cleanElement(element);
  if (type === "image/svg+xml")
    return new XMLSerializer().serializeToString(parsed);
  const root = parsed.documentElement;
  let head = parsed.head ?? root.querySelector("head");
  if (!head) {
    head = parsed.createElementNS(XHTML, "head");
    root.prepend(head);
  }
  const meta = parsed.createElementNS(XHTML, "meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", policy);
  head.prepend(meta);
  return new XMLSerializer().serializeToString(parsed);
}

/** The resources the reader cleans: the book's pages, SVG pictures and style sheets. */
const cleaned = new Set([
  "application/xhtml+xml",
  "text/html",
  "image/svg+xml",
  "text/css",
]);

/** A resource of type `type` the reader is about to show, cleaned. */
const transform = (text: string, type: string) =>
  type === "text/css" ? cleanCss(text) : clean(text, type);

export const BookMarkup = { policy, clean, cleaned, transform } as const;
