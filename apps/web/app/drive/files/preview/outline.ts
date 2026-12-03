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

export const OUTLINE_LIMITS = { sections: 500, blocks: 20_000 } as const;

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

const clean = (text: string) => text.replace(/\s+/g, " ").trim();

function pptxTable(table: XmlElement) {
  return XmlTree.findAll(table, "a:tr").map((row) =>
    XmlTree.findAll(row, "a:tc").map((cell) =>
      XmlTree.findAll(cell, "a:p")
        .map((paragraph) => clean(XmlTree.textOf(paragraph)))
        .join("\n"),
    ),
  );
}

function pptxSlide(files: Record<string, Uint8Array>, part: string): Section {
  const slide = parse(files, part);
  const links = relationships(files, part);
  const blocks: Block[] = [];
  let title: string | null = null;
  const visit = (node: XmlElement) => {
    for (const child of node.children) {
      if (typeof child === "string") continue;
      if (child.name === "p:sp") {
        const placeholder = XmlTree.find(child, "p:ph")?.attributes.type;
        const paragraphs = XmlTree.findAll(child, "a:p");
        const isTitle = placeholder === "title" || placeholder === "ctrTitle";
        if (isTitle && title === null) {
          title = paragraphs.map((p) => clean(XmlTree.textOf(p))).join(" ");
          continue;
        }
        for (const paragraph of paragraphs) {
          const text = clean(XmlTree.textOf(paragraph));
          if (text === "") continue;
          const level = Number(
            XmlTree.find(paragraph, "a:pPr")?.attributes.lvl ?? 0,
          );
          blocks.push({
            type: "item",
            level: Number.isFinite(level) ? level : 0,
            text,
          });
        }
      } else if (child.name === "p:pic") {
        const id = XmlTree.find(child, "a:blip")?.attributes["r:embed"];
        const path = id === undefined ? undefined : links.get(id);
        if (path !== undefined) blocks.push({ type: "image", path });
      } else if (child.name === "p:graphicFrame") {
        const table = XmlTree.find(child, "a:tbl");
        if (table !== undefined)
          blocks.push({ type: "table", rows: pptxTable(table) });
      } else visit(child);
    }
  };
  const tree = XmlTree.find(slide, "p:spTree");
  if (tree !== undefined) visit(tree);
  return { title, blocks };
}

function pptx(files: Record<string, Uint8Array>): Section[] {
  const part = "ppt/presentation.xml";
  const links = relationships(files, part);
  return XmlTree.findAll(parse(files, part), "p:sldId").flatMap((slide) => {
    const id = slide.attributes["r:id"];
    const path = id === undefined ? undefined : links.get(id);
    return path === undefined || files[path] === undefined
      ? []
      : [pptxSlide(files, path)];
  });
}

/** OpenDocument text, headings, lists, tables and pictures inside `node`, in order. */
function odfBlocks(node: XmlElement, blocks: Block[], level = 0) {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    switch (child.name) {
      case "text:h": {
        const text = clean(XmlTree.textOf(child));
        const outline = Number(child.attributes["text:outline-level"] ?? 1);
        if (text !== "")
          blocks.push({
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
            blocks.push({ type: "image", path: path.replace(/^\.\//, "") });
        }
        const text = clean(XmlTree.textOf(child));
        if (text !== "")
          blocks.push(
            level > 0
              ? { type: "item", level: level - 1, text }
              : { type: "paragraph", text },
          );
        break;
      }
      case "text:list":
        for (const item of child.children)
          if (typeof item !== "string") odfBlocks(item, blocks, level + 1);
        break;
      case "table:table":
        blocks.push({
          type: "table",
          rows: XmlTree.findAll(child, "table:table-row").map((row) =>
            XmlTree.findAll(row, "table:table-cell").map((cell) =>
              clean(XmlTree.textOf(cell)),
            ),
          ),
        });
        break;
      case "draw:image": {
        const path = child.attributes["xlink:href"];
        if (path !== undefined && !/^[a-z]+:/i.test(path))
          blocks.push({ type: "image", path: path.replace(/^\.\//, "") });
        break;
      }
      default:
        odfBlocks(child, blocks, level);
    }
  }
  return blocks;
}

function odp(files: Record<string, Uint8Array>): Section[] {
  return XmlTree.findAll(parse(files, "content.xml"), "draw:page").map(
    (page) => {
      let title: string | null = null;
      const blocks: Block[] = [];
      for (const frame of XmlTree.findAll(page, "draw:frame")) {
        if (
          frame.attributes["presentation:class"] === "title" &&
          title === null
        ) {
          title = clean(XmlTree.textOf(frame));
          continue;
        }
        odfBlocks(frame, blocks);
      }
      return { title, blocks };
    },
  );
}

function odt(files: Record<string, Uint8Array>): Section[] {
  const body = XmlTree.find(parse(files, "content.xml"), "office:text");
  return [
    { title: null, blocks: body === undefined ? [] : odfBlocks(body, []) },
  ];
}

const readers: Record<
  "pptx" | "odp" | "odt",
  (files: Record<string, Uint8Array>) => Section[]
> = {
  pptx,
  odp,
  odt,
};

/** Sections cut to the outline's limits. */
function bounded(all: Section[]) {
  let budget: number = OUTLINE_LIMITS.blocks;
  const sections = all.slice(0, OUTLINE_LIMITS.sections).map((section) => {
    const blocks = section.blocks.slice(0, Math.max(0, budget));
    budget -= blocks.length;
    return { ...section, blocks };
  });
  return {
    sections,
    moreSections:
      all.length > OUTLINE_LIMITS.sections ||
      all.reduce((count, section) => count + section.blocks.length, 0) >
        OUTLINE_LIMITS.blocks,
  };
}

const paragraphBlocks = (paragraphs: string[]): Block[] =>
  paragraphs.map((text) => ({ type: "paragraph", text }));

function read(bytes: Uint8Array, format: OutlineFormat): Outline {
  if (format === "doc") {
    const word = LegacyWord.read(bytes);
    if (word.type !== "ready") return word;
    return {
      type: "ready",
      ...bounded([{ title: null, blocks: paragraphBlocks(word.paragraphs) }]),
      images: {},
    };
  }
  if (format === "ppt") {
    const slides = LegacySlides.read(bytes);
    if (slides.type !== "ready") return slides;
    return {
      type: "ready",
      ...bounded(
        slides.slides.map((slide) => ({
          title: slide.title,
          blocks: paragraphBlocks(slide.paragraphs),
        })),
      ),
      images: {},
    };
  }
  if (format === "rtf") {
    const rtf = Rtf.read(bytes);
    if (rtf.type !== "ready") return rtf;
    const blocks = rtf.blocks.slice(0, OUTLINE_LIMITS.blocks);
    return {
      type: "ready",
      sections: [{ title: null, blocks }],
      images: rtf.images,
      moreSections: rtf.blocks.length > blocks.length,
    };
  }
  const unpacked = OfficePackage.read(bytes);
  if (unpacked.type !== "ready") return unpacked;
  try {
    const all = readers[format](unpacked.files);
    const { sections, moreSections } = bounded(all);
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
