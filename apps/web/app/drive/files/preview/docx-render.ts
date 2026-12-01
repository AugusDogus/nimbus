import { parseAsync, renderDocument, type HElement } from "docx-preview";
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

/** The page around the document: the frame's background shows between its pages. */
const frameCss = `
html, body { margin: 0; background: transparent; }
.docx-wrapper { background: transparent !important; padding: 16px !important; }
.docx-wrapper > section.docx { box-shadow: 0 1px 3px rgb(0 0 0 / 0.2) !important; margin-bottom: 16px !important; }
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
  const nodes = await renderDocument(parsed, options);
  const root = target.createElement("div");
  for (const node of nodes) root.appendChild(node);
  InertHtml.clean(root);
  return InertHtml.page(root.innerHTML, frameCss);
}

export const DocxRender = { render } as const;
