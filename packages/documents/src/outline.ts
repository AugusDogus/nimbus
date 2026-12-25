import { LegacySlides } from "./legacy-slides";
import { LegacyWord } from "./legacy-word";
import { OfficePackage } from "./office-package";
import { Rtf } from "./rtf";
import { XmlTree, type XmlElement } from "./xml-tree";

/**
 * A document's text and pictures in reading order, without its layout: what slides (pptx, odp,
 * ppt) and text document (odt, rtf, doc) previews show. Each section is a slide, or the whole
 * document. Word and PowerPoint 97-2003 files give their text only.
 */
export type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "item"; level: number; text: string }
  | { type: "table"; rows: string[][] }
  | { type: "image"; path: string };

export type Section = { title: string | null; blocks: Block[] };

export type OutlineFormat = "pptx" | "odp" | "odt" | "rtf" | "doc" | "ppt";

export type Outline =
  | {
      type: "ready";
      sections: Section[];
      /** The pictures the blocks show, by path in the package. */
      images: Record<string, { mime: string; bytes: Uint8Array }>;
      moreSections: boolean;
    }
  | { type: "too-large" }
  | { type: "encrypted" }
  | { type: "damaged" };

/** Sections and blocks shown; a table's cells count as blocks. */
export const OUTLINE_LIMITS = { sections: 500, blocks: 20_000 } as const;

/**
 * What is left to read, spent as the readers go, so reading stops where the outline would be
 * cut rather than after the whole file. `more` says something was left unread.
 */
type Budget = { sections: number; blocks: number; more: boolean };

const fullBudget = (): Budget => ({ ...OUTLINE_LIMITS, more: false });

/** Whether one more section fits, spending it if so. */
function takeSection(budget: Budget) {
  if (budget.more || budget.sections === 0) {
    budget.more = true;
    return false;
  }
  budget.sections -= 1;
  return true;
}

/** Adds `block` if it fits, and says whether reading may go on. */
function add(budget: Budget, blocks: Block[], block: Block) {
  if (budget.more || budget.blocks === 0) {
    budget.more = true;
    return false;
  }
  budget.blocks -= 1;
  blocks.push(block);
  return true;
}

/** A table of the rows whose cells fit, each row costing its cells; null when none fit. */
function table(
  budget: Budget,
  rows: XmlElement[][],
  text: (cell: XmlElement) => string,
): Block | null {
  const kept: string[][] = [];
  for (const row of rows) {
    const cost = Math.max(1, row.length);
    if (budget.more || budget.blocks < cost) {
      budget.more = true;
      break;
    }
    budget.blocks -= cost;
    kept.push(row.map(text));
  }
  return kept.length === 0 ? null : { type: "table", rows: kept };
}

const imageTypes: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
};

const decoder = new TextDecoder();

class Refusal extends Error {
  constructor(readonly reason: "too-large" | "damaged") {
    super(reason);
  }
}

function parse(files: Record<string, Uint8Array>, path: string): XmlElement {
  const bytes = files[path];
  if (bytes === undefined) throw new Refusal("damaged");
  const read = XmlTree.read(decoder.decode(bytes));
  if (read.type !== "ready") throw new Refusal(read.type);
  return read.root;
}

/** A relationship target, relative to the part that names it, as a path in the package. */
function resolve(part: string, target: string) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = part.split("/").slice(0, -1);
  for (const piece of target.split("/"))
    if (piece === "..") parts.pop();
    else if (piece !== ".") parts.push(piece);
  return parts.join("/");
}

/** The part's relationships: id to package path, for targets inside the package only. */
function relationships(files: Record<string, Uint8Array>, part: string) {
  const slash = part.lastIndexOf("/");
  const path = `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
  const targets = new Map<string, string>();
  if (files[path] === undefined) return targets;
  for (const relation of XmlTree.findAll(parse(files, path), "Relationship")) {
    const { Id, Target, TargetMode } = relation.attributes;
    if (Id !== undefined && Target !== undefined && TargetMode !== "External")
      targets.set(Id, resolve(part, Target));
  }
  return targets;
}

/** The text inside `element`, with breaks, tabs and the ends of paragraphs in it as spaces. */
function textOf(element: XmlElement): string {
  return element.children
    .map((child) => {
      if (typeof child === "string") return child;
      switch (child.name) {
        case "a:br":
        case "text:line-break":
        case "text:tab":
        case "text:s":
          return " ";
        case "text:p":
        case "text:h":
          return `${textOf(child)} `;
        default:
          return textOf(child);
      }
    })
    .join("");
}

const clean = (text: string) => text.replace(/\s+/g, " ").trim();

function pptxTable(budget: Budget, element: XmlElement) {
  return table(
    budget,
    XmlTree.findAll(element, "a:tr").map((row) => XmlTree.findAll(row, "a:tc")),
    (cell) =>
      XmlTree.findAll(cell, "a:p")
        .map((paragraph) => clean(textOf(paragraph)))
        .join("\n"),
  );
}

function pptxSlide(
  files: Record<string, Uint8Array>,
  part: string,
  budget: Budget,
): Section {
  const slide = parse(files, part);
  const links = relationships(files, part);
  const blocks: Block[] = [];
  let title: string | null = null;
  const visit = (node: XmlElement) => {
    for (const child of node.children) {
      if (budget.more) return;
      if (typeof child === "string") continue;
      if (child.name === "p:sp") {
        const placeholder = XmlTree.find(child, "p:ph")?.attributes.type;
        const paragraphs = XmlTree.findAll(child, "a:p");
        const isTitle = placeholder === "title" || placeholder === "ctrTitle";
        if (isTitle && title === null) {
          title = paragraphs.map((p) => clean(textOf(p))).join(" ");
          continue;
        }
        for (const paragraph of paragraphs) {
          const text = clean(textOf(paragraph));
          if (text === "") continue;
          const level = Number(
            XmlTree.find(paragraph, "a:pPr")?.attributes.lvl ?? 0,
          );
          const item: Block = {
            type: "item",
            level: Number.isFinite(level) ? level : 0,
            text,
          };
          if (!add(budget, blocks, item)) return;
        }
      } else if (child.name === "p:pic") {
        const id = XmlTree.find(child, "a:blip")?.attributes["r:embed"];
        const path = id === undefined ? undefined : links.get(id);
        if (path !== undefined) add(budget, blocks, { type: "image", path });
      } else if (child.name === "p:graphicFrame") {
        const element = XmlTree.find(child, "a:tbl");
        const found = element && pptxTable(budget, element);
        if (found) blocks.push(found);
      } else visit(child);
    }
  };
  const tree = XmlTree.find(slide, "p:spTree");
  if (tree !== undefined) visit(tree);
  return { title, blocks };
}

function pptx(files: Record<string, Uint8Array>, budget: Budget): Section[] {
  const part = "ppt/presentation.xml";
  const links = relationships(files, part);
  const sections: Section[] = [];
  for (const slide of XmlTree.findAll(parse(files, part), "p:sldId")) {
    const id = slide.attributes["r:id"];
    const path = id === undefined ? undefined : links.get(id);
    if (path === undefined || files[path] === undefined) continue;
    // Each slide is a part of its own: past the budget, the rest are never parsed.
    if (budget.blocks === 0 || !takeSection(budget)) {
      budget.more = true;
      break;
    }
    sections.push(pptxSlide(files, path, budget));
  }
  return sections;
}

/** OpenDocument text, headings, lists, tables and pictures inside `node`, in order. */
function odfBlocks(
  node: XmlElement,
  budget: Budget,
  blocks: Block[],
  level = 0,
) {
  for (const child of node.children) {
    if (budget.more) break;
    if (typeof child === "string") continue;
    switch (child.name) {
      case "text:h": {
        const text = clean(textOf(child));
        const outline = Number(child.attributes["text:outline-level"] ?? 1);
        if (text !== "")
          add(budget, blocks, {
            type: "heading",
            level: Number.isFinite(outline)
              ? Math.min(Math.max(outline, 1), 6)
              : 1,
            text,
          });
        break;
      }
      case "text:p": {
        for (const image of XmlTree.findAll(child, "draw:image")) {
          const path = image.attributes["xlink:href"];
          if (path !== undefined && !/^[a-z]+:/i.test(path))
            add(budget, blocks, {
              type: "image",
              path: path.replace(/^\.\//, ""),
            });
        }
        const text = clean(textOf(child));
        if (text !== "")
          add(
            budget,
            blocks,
            level > 0
              ? { type: "item", level: level - 1, text }
              : { type: "paragraph", text },
          );
        break;
      }
      case "text:list":
        for (const item of child.children)
          if (typeof item !== "string")
            odfBlocks(item, budget, blocks, level + 1);
        break;
      case "table:table": {
        const found = table(
          budget,
          XmlTree.findAll(child, "table:table-row").map((row) =>
            XmlTree.findAll(row, "table:table-cell"),
          ),
          (cell) => clean(textOf(cell)),
        );
        if (found) blocks.push(found);
        break;
      }
      case "draw:image": {
        const path = child.attributes["xlink:href"];
        if (path !== undefined && !/^[a-z]+:/i.test(path))
          add(budget, blocks, {
            type: "image",
            path: path.replace(/^\.\//, ""),
          });
        break;
      }
      // What change tracking keeps of deleted text.
      case "text:tracked-changes":
        break;
      default:
        odfBlocks(child, budget, blocks, level);
    }
  }
  return blocks;
}

/** A slide's title and what its shapes hold, in order, without speaker notes or comments. */
function odpSlide(page: XmlElement, budget: Budget): Section {
  const blocks: Block[] = [];
  let title: string | null = null;
  const visit = (node: XmlElement) => {
    for (const child of node.children) {
      if (budget.more) return;
      if (typeof child === "string") continue;
      if (
        child.name === "presentation:notes" ||
        child.name === "office:annotation"
      )
        continue;
      if (child.name === "draw:g") visit(child);
      else if (
        child.name === "draw:frame" &&
        child.attributes["presentation:class"] === "title" &&
        title === null
      )
        title = clean(textOf(child));
      else odfBlocks(child, budget, blocks);
    }
  };
  visit(page);
  return { title, blocks };
}

function odp(files: Record<string, Uint8Array>, budget: Budget): Section[] {
  const sections: Section[] = [];
  for (const page of XmlTree.findAll(
    parse(files, "content.xml"),
    "draw:page",
  )) {
    if (budget.blocks === 0 || !takeSection(budget)) {
      budget.more = true;
      break;
    }
    sections.push(odpSlide(page, budget));
  }
  return sections;
}

function odt(files: Record<string, Uint8Array>, budget: Budget): Section[] {
  const body = XmlTree.find(parse(files, "content.xml"), "office:text");
  takeSection(budget);
  return [
    {
      title: null,
      blocks: body === undefined ? [] : odfBlocks(body, budget, []),
    },
  ];
}

const readers: Record<
  "pptx" | "odp" | "odt",
  (files: Record<string, Uint8Array>, budget: Budget) => Section[]
> = {
  pptx,
  odp,
  odt,
};

/** Sections of paragraphs, cut to the outline's limits. */
function bounded(all: { title: string | null; paragraphs: string[] }[]) {
  const budget = fullBudget();
  const sections: Section[] = [];
  for (const each of all) {
    if (budget.blocks === 0 || !takeSection(budget)) {
      budget.more = true;
      break;
    }
    const blocks: Block[] = [];
    for (const text of each.paragraphs)
      if (!add(budget, blocks, { type: "paragraph", text })) break;
    sections.push({ title: each.title, blocks });
  }
  return { sections, moreSections: budget.more };
}

function read(bytes: Uint8Array, format: OutlineFormat): Outline {
  if (format === "doc") {
    const word = LegacyWord.read(bytes);
    if (word.type !== "ready") return word;
    return {
      type: "ready",
      ...bounded([{ title: null, paragraphs: word.paragraphs }]),
      images: {},
    };
  }
  if (format === "ppt") {
    const slides = LegacySlides.read(bytes);
    if (slides.type !== "ready") return slides;
    return {
      type: "ready",
      ...bounded(slides.slides),
      images: {},
    };
  }
  if (format === "rtf") {
    const rtf = Rtf.read(bytes, OUTLINE_LIMITS.blocks);
    if (rtf.type !== "ready") return rtf;
    return {
      type: "ready",
      sections: [{ title: null, blocks: rtf.blocks }],
      images: rtf.images,
      moreSections: rtf.more,
    };
  }
  const unpacked = OfficePackage.read(bytes);
  if (unpacked.type !== "ready") return unpacked;
  try {
    const budget = fullBudget();
    const sections = readers[format](unpacked.files, budget);
    const moreSections = budget.more;
    const images: Record<string, { mime: string; bytes: Uint8Array }> = {};
    for (const section of sections)
      for (const block of section.blocks) {
        if (block.type !== "image") continue;
        const mime =
          imageTypes[block.path.split(".").pop()?.toLowerCase() ?? ""];
        const file = unpacked.files[block.path];
        if (mime !== undefined && file !== undefined)
          images[block.path] = { mime, bytes: file };
      }
    return {
      type: "ready",
      sections: sections.map((section) => ({
        ...section,
        // Pictures the browser cannot show, such as EMF, or missing ones, are left out.
        blocks: section.blocks.filter(
          (block) => block.type !== "image" || images[block.path] !== undefined,
        ),
      })),
      images,
      moreSections,
    };
  } catch (error) {
    if (error instanceof Refusal) return { type: error.reason };
    return { type: "damaged" };
  }
}

export const Outline = { read } as const;
