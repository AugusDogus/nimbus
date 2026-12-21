/**
 * A book's own documents, made inert before the reader shows them. Book markup is untrusted and
 * shows to anyone a link reaches, so three things keep it inert, each enough on its own for
 * scripts: the reader's frames have no `allow-scripts` (see patches/foliate-js@1.0.1.patch),
 * each document gets the policy below, which runs nothing and fetches nothing from a network,
 * and the markup loses what could run, submit, navigate or fetch: scripts, handlers, forms,
 * nested frames, `<base>`, `http-equiv` metas and every address that leaves the book. A link
 * stays a link only to a fragment, to one of an EPUB's own pages, or to a Kindle position in its
 * own form (see `destination`); any other stays as text, with its address kept in
 * `data-book-href`, never followed, as does every image map area, which a browser follows
 * without the reader. A link to one of the book's own resource addresses loses its address: a
 * frame sent there would show the resource outside the reader.
 *
 * Foliate cleans only resources whose declared media type matches its list exactly, and shows a
 * spine page of any other type as raw bytes, so `prepare` normalizes every type first, shows a
 * spine SVG as an XHTML page and empties spine pages of any other type.
 */
import type { Book } from "foliate-js/epub.js";
import { InertHtml } from "./inert-html";

const XHTML = "http://www.w3.org/1999/xhtml";
const XHTML_TYPE = "application/xhtml+xml";
const HTML_TYPE = "text/html";
const SVG_TYPE = "image/svg+xml";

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

/**
 * How a book's links within it are written: an EPUB's are relative addresses of its `pages`,
 * the manifest addresses of its spine; a Kindle book's name a position (`kindle:pos:`) or, in
 * MOBI 6, a byte offset (`filepos:`), which Foliate resolves itself and which no browser can
 * fetch.
 */
export type BookLinks =
  | { kind: "epub"; pages: ReadonlySet<string> }
  | { kind: "kindle" };
const kindlePosition =
  /^(?:kindle:pos:fid:[0-9a-v]+:off:[0-9a-v]+|filepos:\d+)$/i;
/** Addresses the reader made for the book's own resources. */
const local = /^\s*(?:blob:|data:)/i;
/**
 * C0 controls and DEL: a browser drops tabs and line breaks from an address and trims the
 * others from its ends, so the text checked would not be the address followed.
 */
const control = /[\u0000-\u001f\u007f]/;
/** An address naming a scheme or an authority, which Foliate would not resolve in the book. */
const absolute = /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/i;
/** The base Foliate resolves a page's addresses against (epub.js `resolveURL`). */
const foliateRoot = "https://invalid.invalid/";

/**
 * The manifest address Foliate navigates to for `href` in the page at `base`, as its epub.js
 * `resolveURL` and `EPUB.resolveHref` find it, or null when it would find none.
 */
function pagePath(href: string, base: string) {
  if (base.includes(":") && !base.startsWith("OEBPS")) return null;
  try {
    // Foliate's own repair for the first comma Calibre escapes.
    const url = new URL(href.replace(/%2c/, ","), foliateRoot + base);
    url.search = "";
    if (!url.href.startsWith(foliateRoot)) return null;
    const [path = ""] = decodeURI(url.href.slice(foliateRoot.length)).split(
      "#",
    );
    return decodeURI(path);
  } catch {
    return null;
  }
}

/**
 * Where a link written `href`, in the book's document at `base`, may go: `keep` for a fragment,
 * one of an EPUB's pages as Foliate resolves it, or a Kindle position in its own form; `drop`
 * for an address of the reader's own resources; `inert`, kept only as text, otherwise.
 */
function destination(
  href: string,
  links: BookLinks,
  base: string,
): "keep" | "inert" | "drop" {
  if (control.test(href)) return "inert";
  const written = href.replace(/^ +| +$/g, "");
  if (local.test(written)) return "drop";
  if (written.startsWith("#")) return "keep";
  if (links.kind === "kindle")
    return kindlePosition.test(written) ? "keep" : "inert";
  if (absolute.test(written)) return "inert";
  const path = pagePath(written, base);
  return path !== null && links.pages.has(path) ? "keep" : "inert";
}

/** The book's CSS, keeping only addresses of its own resources. */
const cleanCss = (text: string) =>
  InertHtml.cleanCss(text, (address) => local.test(address.trim()));

function cleanElement(element: Element, links: BookLinks, base: string) {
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
      if (name === "a" || name === "area") {
        const where = destination(value, links, base);
        if (where === "keep" && name === "a") continue;
        if (where !== "drop") element.setAttribute("data-book-href", value);
        element.removeAttributeNode(attribute);
      } else if (
        control.test(value) ||
        !(local.test(value) || value.trim().startsWith("#"))
      )
        // Elsewhere, as in an SVG's `use`, only fragments and the book's own resources.
        element.removeAttributeNode(attribute);
    }
  }
  if (name === "style")
    element.textContent = cleanCss(element.textContent ?? "");
  if (unwrapped.has(name)) element.replaceWith(...element.childNodes);
}

/** A document that shows nothing, for markup that would not parse or a page never shown. */
const empty = (type: string) =>
  type === HTML_TYPE
    ? `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body></body></html>`
    : `<html xmlns="${XHTML}"><head><meta http-equiv="Content-Security-Policy" content="${policy}"/></head><body/></html>`;

/**
 * An XHTML page holding `root`, an XHTML document's root that is not XHTML's `html`, such as a
 * spine SVG's: only an `html` page's head can carry the policy. A picture's `viewBox` becomes
 * the page's viewport, which fixed layouts size it by.
 */
function pageOf(root: Element) {
  const page = document.implementation.createDocument(XHTML, "html", null);
  const head = page.createElementNS(XHTML, "head");
  const body = page.createElementNS(XHTML, "body");
  const [, , width, height] =
    root
      .getAttribute("viewBox")
      ?.trim()
      .split(/[\s,]+/) ?? [];
  if (width && height) {
    const viewport = page.createElementNS(XHTML, "meta");
    viewport.setAttribute("name", "viewport");
    viewport.setAttribute("content", `width=${width}, height=${height}`);
    head.append(viewport);
  }
  body.append(page.importNode(root, true));
  page.documentElement.append(head, body);
  return page;
}

const noLinks: BookLinks = { kind: "epub", pages: new Set() };

/**
 * `source`, a document of media type `type` (XHTML, HTML or SVG) at `base` in the book, as the
 * reader prepared it, cleaned and serialized. XHTML and HTML documents get the policy as their
 * first element.
 */
function clean(
  source: string,
  type: string,
  links: BookLinks = noLinks,
  base = "",
) {
  const parsed = new DOMParser().parseFromString(
    source,
    type === HTML_TYPE || type === SVG_TYPE ? type : XHTML_TYPE,
  );
  if (parsed.querySelector("parsererror") || !parsed.documentElement)
    return type === SVG_TYPE
      ? "<svg xmlns='http://www.w3.org/2000/svg'/>"
      : empty(type);
  // Processing instructions can name style sheets from anywhere.
  for (const node of [...parsed.childNodes])
    if (node.nodeType === Node.PROCESSING_INSTRUCTION_NODE) node.remove();
  for (const element of [...parsed.getElementsByTagName("*")])
    if (element.isConnected) cleanElement(element, links, base);
  if (type === SVG_TYPE) return new XMLSerializer().serializeToString(parsed);
  const page =
    parsed.documentElement.localName === "html" &&
    parsed.documentElement.namespaceURI === XHTML
      ? parsed
      : pageOf(parsed.documentElement);
  const root = page.documentElement;
  let head = page.head ?? root.querySelector("head");
  if (!head) {
    head = page.createElementNS(XHTML, "head");
    root.prepend(head);
  }
  const meta = page.createElementNS(XHTML, "meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", policy);
  head.prepend(meta);
  return new XMLSerializer().serializeToString(page);
}

/** A media type as Foliate compares it: lower case, without parameters such as `charset`. */
const mediaType = (type: string) =>
  (type.split(";", 1)[0] ?? "").trim().toLowerCase();

/** The resources the reader cleans: the book's pages, SVG pictures and style sheets. */
const cleaned = new Set([XHTML_TYPE, HTML_TYPE, SVG_TYPE, "text/css"]);

/**
 * Makes `book`'s manifest safe to load, before any page shows: each item's media type
 * normalized, so Foliate sends every page, picture and style sheet through cleaning; a spine
 * SVG shown as an XHTML page, so it carries the policy; and a spine page of any other type
 * loaded as XHTML too, to be emptied. Returns the addresses of those emptied pages.
 */
function prepare(book: Book): ReadonlySet<string> {
  const { manifest, spine } = book.resources;
  for (const item of manifest) item.mediaType = mediaType(item.mediaType);
  const emptied = new Set<string>();
  for (const { idref } of spine) {
    const item = book.resources.getItemByID(idref);
    if (!item || item.mediaType === XHTML_TYPE || item.mediaType === HTML_TYPE)
      continue;
    if (item.mediaType !== SVG_TYPE) emptied.add(item.href);
    item.mediaType = XHTML_TYPE;
  }
  return emptied;
}

/** A resource of type `type` at `base` in the book, which the reader is about to show, cleaned. */
const transform = (
  text: string,
  type: string,
  links: BookLinks = noLinks,
  base = "",
) => (type === "text/css" ? cleanCss(text) : clean(text, type, links, base));

/** What an emptied page shows instead of what the book holds there: nothing, with the policy. */
const blank = empty(XHTML_TYPE);

export const BookMarkup = {
  policy,
  blank,
  clean,
  cleaned,
  destination,
  mediaType,
  prepare,
  transform,
} as const;
