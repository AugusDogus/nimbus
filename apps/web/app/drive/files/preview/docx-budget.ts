import { XmlTree, type XmlElement } from "@nimbus/documents/xml-tree";

/**
 * What a Word document would cost to draw, estimated from its unpacked parts before any of it
 * is parsed on the page: the parsing, drawing, cleaning and serializing that follow run on the
 * main thread with no time limit, so a document past these limits is refused up front.
 *
 * Headers and footers are drawn again on every page the preview splits the document into (at
 * each section, page break and paragraph that starts a page), so they count once per page.
 */
export const DOCX_LIMITS = {
  /** XML elements parsed and drawn. */
  nodes: 1_000_000,
  /** Pictures drawn, each reference counted. */
  images: 5_000,
  /** The drawn page's estimated size: its parts' text, and each picture as a data URL. */
  renderedBytes: 64 * 1024 * 1024,
} as const;

export type DocxLimits = { [Key in keyof typeof DOCX_LIMITS]: number };

export type DocxCost = { nodes: number; images: number; renderedBytes: number };

const decoder = new TextDecoder();

/** How many times `needle` occurs in `text`. */
function occurrences(text: string, needle: string) {
  let count = 0;
  for (
    let at = text.indexOf(needle);
    at !== -1;
    at = text.indexOf(needle, at + needle.length)
  )
    count += 1;
  return count;
}

/** Elements in `text`: each `<` that opens a tag, not a closing tag, comment or declaration. */
function elements(text: string) {
  let count = 0;
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", at + 1)) {
    const next = text.charAt(at + 1);
    if (next !== "/" && next !== "?" && next !== "!") count += 1;
  }
  return count;
}

/** The values of every `name="..."` attribute in `text`, in one pass. */
function* values(text: string, name: string) {
  const needle = `${name}="`;
  for (
    let at = text.indexOf(needle);
    at !== -1;
    at = text.indexOf(needle, at + needle.length)
  ) {
    const start = at + needle.length;
    const end = text.indexOf('"', start);
    if (end === -1) return;
    yield text.slice(start, end);
  }
}

const readXml = (files: Record<string, Uint8Array>, path: string) => {
  const bytes = files[path];
  if (bytes === undefined) return null;
  const read = XmlTree.read(decoder.decode(bytes));
  return read.type === "ready" ? read.root : null;
};

/** A relationship target, relative to the part that names it, as a path in the package. */
function resolve(part: string, target: string) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = part.split("/").slice(0, -1);
  for (const piece of target.split("/"))
    if (piece === "..") parts.pop();
    else if (piece !== ".") parts.push(piece);
  return parts.join("/");
}

/** The part's relationships inside the package: id to its type's last word and its path. */
function relationships(files: Record<string, Uint8Array>, part: string) {
  const slash = part.lastIndexOf("/");
  const root = readXml(
    files,
    `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`,
  );
  const found = new Map<string, { type: string; path: string }>();
  if (root === null) return found;
  for (const relation of XmlTree.findAll(root, "Relationship")) {
    const { Id, Type, Target, TargetMode } = relation.attributes;
    if (Id === undefined || Target === undefined || TargetMode === "External")
      continue;
    found.set(Id, {
      type: Type?.split("/").pop() ?? "",
      path: resolve(part, Target),
    });
  }
  return found;
}

/** Ids of paragraph styles that start a page, through the styles they are based on. */
function pageBreakStyles(files: Record<string, Uint8Array>) {
  const root = readXml(files, "word/styles.xml");
  const breaking = new Set<string>();
  if (root === null) return breaking;
  const styles = new Map<string, XmlElement>();
  for (const style of XmlTree.findAll(root, "w:style")) {
    const id = style.attributes["w:styleId"];
    if (id !== undefined) styles.set(id, style);
  }
  for (const id of styles.keys()) {
    let current = styles.get(id);
    // Based-on chains are short; a loop in a damaged file stops at the bound.
    for (let depth = 0; current !== undefined && depth < 32; depth++) {
      const own = XmlTree.find(current, "w:pageBreakBefore");
      if (own !== undefined) {
        const value = own.attributes["w:val"];
        if (value !== "0" && value !== "false") breaking.add(id);
        break;
      }
      const based = XmlTree.find(current, "w:basedOn")?.attributes["w:val"];
      current = based === undefined ? undefined : styles.get(based);
    }
  }
  return breaking;
}

/** Pages the preview splits the document into, counted generously. */
function pages(document: string, breakingStyles: ReadonlySet<string>) {
  // Each paragraph's section properties end a section; the body's own, last, ends the final one.
  let count =
    1 +
    Math.max(0, occurrences(document, "<w:sectPr") - 1) +
    occurrences(document, 'w:type="page"') +
    occurrences(document, "<w:pageBreakBefore");
  if (breakingStyles.size > 0)
    for (const style of values(document, "<w:pStyle w:val"))
      if (breakingStyles.has(style)) count += 1;
  return count;
}

/** A picture's size as a data URL: base64 is four characters for every three bytes. */
const dataUrlBytes = (bytes: number) => Math.ceil(bytes / 3) * 4 + 32;

/** What drawing the document in `files` would cost, as DOCX_LIMITS counts it. */
function cost(files: Record<string, Uint8Array>): DocxCost {
  const main = "word/document.xml";
  const document = files[main] === undefined ? "" : decoder.decode(files[main]);
  const repeated = new Set(
    [...relationships(files, main).values()]
      .filter(({ type }) => type === "header" || type === "footer")
      .map(({ path }) => path),
  );
  const pageCount = pages(document, pageBreakStyles(files));
  const total: DocxCost = { nodes: 0, images: 0, renderedBytes: 0 };
  for (const [path, bytes] of Object.entries(files)) {
    if (!path.endsWith(".xml") && !path.endsWith(".rels")) continue;
    const text = path === main ? document : decoder.decode(bytes);
    const times = repeated.has(path) ? pageCount : 1;
    const links = relationships(files, path);
    let images = 0;
    let imageBytes = 0;
    // Pictures are drawn from DrawingML's r:embed and VML's r:id.
    for (const name of ["r:embed", "r:id"])
      for (const id of values(text, name)) {
        const link = links.get(id);
        if (link?.type !== "image") continue;
        images += 1;
        imageBytes += dataUrlBytes(files[link.path]?.length ?? 0);
      }
    total.nodes += elements(text) * times;
    total.images += images * times;
    total.renderedBytes += (text.length + imageBytes) * times;
  }
  return total;
}

/** Whether the document in `files` can be drawn within `limits`. */
function fits(
  files: Record<string, Uint8Array>,
  limits: DocxLimits = DOCX_LIMITS,
) {
  const estimate = cost(files);
  return (
    estimate.nodes <= limits.nodes &&
    estimate.images <= limits.images &&
    estimate.renderedBytes <= limits.renderedBytes
  );
}

export const DocxBudget = { cost, fits } as const;
