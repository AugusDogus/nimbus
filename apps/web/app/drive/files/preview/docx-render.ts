import { parseAsync, renderDocument, type HElement } from "docx-preview";
import { DocxFonts } from "./docx-fonts";
import { InertHtml } from "./inert-html";

/**
 * Elements made in a document with no window: nothing in it loads, runs or applies, so the
 * renderer's output stays inert until it is cleaned and handed to the sandboxed frame.
 */
function inertFactory(target: Document) {
  const h = (element: HElement | Node | string): Node => {
    if (typeof element === "string") return target.createTextNode(element);
    if (element instanceof Node) return element;
    const { ns, tagName, className, style, children, ...props } = element;
    if (tagName === "#fragment") {
      const fragment = target.createDocumentFragment();
      for (const child of children ?? []) fragment.appendChild(h(child));
      return fragment;
    }
    if (tagName === "#comment") return target.createComment("");
    const result =
      typeof ns === "string"
        ? target.createElementNS(ns, tagName)
        : target.createElement(tagName);
    if (typeof className === "string") result.setAttribute("class", className);
    if (typeof style === "string") result.setAttribute("style", style);
    else if (style !== undefined && result instanceof HTMLElement)
      Object.assign(result.style, style);
    for (const [key, value] of Object.entries(props))
      if (value !== undefined) Reflect.set(result, key, value);
    for (const child of children ?? []) result.appendChild(h(child));
    return result;
  };
  return h;
}

/**
 * Makes `parsed`, docx-preview's document, read each picture once: every later reference to
 * the same picture gets the same data URL, so a logo in a header drawn on every page is one
 * string in memory rather than one per page. docx-preview types its document loosely, so its
 * methods are checked before they are wrapped; a version without them reads pictures as before.
 */
function shareImages(parsed: unknown) {
  if (typeof parsed !== "object" || parsed === null) return;
  const load: unknown = Reflect.get(parsed, "loadDocumentImage");
  const pathOf: unknown = Reflect.get(parsed, "getPathById");
  if (typeof load !== "function" || typeof pathOf !== "function") return;
  const loaded = new Map<string, Promise<unknown>>();
  Reflect.set(parsed, "loadDocumentImage", (id: unknown, part: unknown) => {
    const owner: unknown = part ?? Reflect.get(parsed, "documentPart");
    const path: unknown = Reflect.apply(pathOf, parsed, [owner, id]);
    const read = (): Promise<unknown> =>
      Promise.resolve(Reflect.apply(load, parsed, [id, part]));
    if (typeof path !== "string") return read();
    const known = loaded.get(path);
    if (known !== undefined) return known;
    const reading = read();
    loaded.set(path, reading);
    return reading;
  });
}

/**
 * The page around the document: the frame's background shows between its pages. Narrower than
 * a page, as on a phone, the text reflows to the frame's width instead: each page loses its
 * fixed size and margins, and pictures and tables shrink to fit.
 */
const frameCss = `
html, body { margin: 0; background: transparent; }
.docx-wrapper { background: transparent !important; padding: 16px !important; }
.docx-wrapper > section.docx { box-shadow: 0 1px 3px rgb(0 0 0 / 0.2) !important; margin-bottom: 16px !important; }
@media (max-width: 720px) {
  .docx-wrapper { padding: 0 !important; align-items: stretch !important; }
  .docx-wrapper > section.docx { width: 100% !important; box-sizing: border-box; min-height: 0 !important; padding: 24px 16px !important; margin-bottom: 8px !important; box-shadow: none !important; overflow-wrap: anywhere; }
  .docx-wrapper > section.docx > header, .docx-wrapper > section.docx > footer { margin: 0 !important; min-height: 0 !important; }
  .docx-wrapper img, .docx-wrapper svg, .docx-wrapper div:has(> img) { max-width: 100% !important; height: auto !important; }
  .docx-wrapper table { width: 100% !important; }
}
`;

/**
 * A Word document as the frame's whole page, from the files OfficePackage unpacked, which
 * docx-preview reads through OfficeZip. The document's own fonts and embedded HTML
 * (alternative content) are never used: both would load what the frame must not.
 */
async function render(files: Record<string, Uint8Array>): Promise<string> {
  const target = document.implementation.createHTMLDocument("");
  const options = {
    useBase64URL: true,
    ignoreFonts: true,
    renderAltChunks: false,
    renderComments: false,
    renderChanges: false,
    experimental: false,
    h: inertFactory(target),
  };
  const parsed: unknown = await parseAsync(files, options);
  shareImages(parsed);
  const nodes = await renderDocument(parsed, options);
  const root = target.createElement("div");
  for (const node of nodes) root.appendChild(node);
  InertHtml.clean(root);
  return InertHtml.page(
    root.innerHTML,
    frameCss + DocxFonts.css(location.origin),
    location.origin,
  );
}

export const DocxRender = { render, shareImages } as const;
