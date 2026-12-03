import { CompoundFile } from "./compound-file";

/**
 * The text of a PowerPoint 97-2003 presentation (.ppt, [MS-PPT]) slide by slide, without
 * formatting: each slide's title and its other text, from its placeholders and text boxes, in
 * the order the presentation shows them. Masters, notes and handouts are left out.
 */
export type LegacySlides =
  | { type: "ready"; slides: LegacySlide[] }
  | { type: "encrypted" }
  | { type: "damaged" };

export type LegacySlide = { title: string | null; paragraphs: string[] };

const record = {
  document: 0x03e8,
  slide: 0x03ee,
  notes: 0x03f0,
  slidePersist: 0x03f3,
  mainMaster: 0x03f8,
  handout: 0x0fc9,
  textHeader: 0x0f9f,
  textChars: 0x0fa0,
  textBytes: 0x0fa8,
  slideListWithText: 0x0ff0,
  userEdit: 0x0ff5,
  persistDirectory: 0x1772,
  clientTextbox: 0xf00d,
} as const;

/** Title and centered title placeholders; other text types are body text. */
const titleTypes = new Set([0, 6]);
const encryptedToken = 0xf3d1c4df;
/** Bounds on nesting and on records read, whatever the file claims. */
const maxDepth = 32;
const maxRecords = 200_000;

class Damaged extends Error {}

function check(condition: boolean): asserts condition {
  if (!condition) throw new Damaged();
}

const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

type PptRecord = { type: number; instance: number; start: number; end: number };

/** The stream's records, read within its bytes, nesting and count bounds. */
function records(stream: Uint8Array) {
  const view = viewOf(stream);
  let read = 0;
  const header = (at: number): PptRecord & { container: boolean } => {
    check(at + 8 <= stream.length && ++read <= maxRecords);
    const versionInstance = view.getUint16(at, true);
    const end = at + 8 + view.getUint32(at + 4, true);
    check(end <= stream.length);
    return {
      type: view.getUint16(at + 2, true),
      instance: versionInstance >> 4,
      container: (versionInstance & 0x0f) === 0x0f,
      start: at + 8,
      end,
    };
  };
  /** The records directly inside `parent`. */
  function* children(parent: { start: number; end: number }) {
    for (let at = parent.start; at + 8 <= parent.end;) {
      const each = header(at);
      check(each.end <= parent.end);
      yield each;
      at = each.end;
    }
  }
  /** Each record inside `parent`, depth first, with the containers it is in. */
  function* walk(
    parent: { start: number; end: number },
    path: readonly number[] = [],
  ): Generator<{ record: PptRecord; path: readonly number[] }> {
    check(path.length <= maxDepth);
    for (const each of children(parent)) {
      yield { record: each, path };
      if (each.container) yield* walk(each, [...path, each.type]);
    }
  }
  return { header, children, walk, view };
}

const utf16 = new TextDecoder("utf-16le");
const latin1 = new TextDecoder("latin1");

/** A text atom's characters, or null for any other record. */
function text(stream: Uint8Array, each: PptRecord) {
  const bytes = stream.subarray(each.start, each.end);
  if (each.type === record.textChars) return utf16.decode(bytes);
  if (each.type === record.textBytes) return latin1.decode(bytes);
  return null;
}

/** Paragraphs end with \r; \v breaks a line within one. */
const paragraphs = (value: string) =>
  value
    .split("\r")
    .map((paragraph) =>
      paragraph
        .replaceAll("\v", "\n")
        // Other control characters stand for fields such as slide numbers and dates.
        .replace(/[\0-\x08\x0e-\x1f]/g, "")
        .trimEnd(),
    )
    // A lone * is a field placeholder, such as a slide number or date with no text of its own.
    .filter((paragraph) => paragraph.trim() !== "" && paragraph.trim() !== "*");

/** Text of `textType` added to `slide`: its title, if it has none yet, or its body. */
function take(slide: LegacySlide, textType: number, found: string | null) {
  if (found === null) return;
  const lines = paragraphs(found);
  if (titleTypes.has(textType) && slide.title === null && lines.length > 0)
    slide.title = lines.join(" ");
  else slide.paragraphs.push(...lines);
}

/** Where each persist object starts, from every edit's persist directory, newer ones winning. */
function persistOffsets(
  stream: Uint8Array,
  reader: ReturnType<typeof records>,
  currentEdit: number,
) {
  const edits: { directory: number; document: number }[] = [];
  const seen = new Set<number>();
  for (let at = currentEdit; ;) {
    check(!seen.has(at) && seen.size < 1000);
    seen.add(at);
    const edit = reader.header(at);
    check(edit.type === record.userEdit && edit.end - edit.start >= 20);
    const offsetLastEdit = reader.view.getUint32(edit.start + 8, true);
    edits.push({
      directory: reader.view.getUint32(edit.start + 12, true),
      document: reader.view.getUint32(edit.start + 16, true),
    });
    if (offsetLastEdit === 0) break;
    at = offsetLastEdit;
  }
  const offsets = new Map<number, number>();
  for (const edit of [...edits].reverse()) {
    const directory = reader.header(edit.directory);
    check(directory.type === record.persistDirectory);
    for (let at = directory.start; at + 4 <= directory.end;) {
      const info = reader.view.getUint32(at, true);
      const first = info & 0xfffff;
      const count = info >>> 20;
      at += 4;
      check(at + count * 4 <= directory.end);
      for (let index = 0; index < count; index++, at += 4)
        offsets.set(first + index, reader.view.getUint32(at, true));
    }
  }
  const latest = edits[0];
  check(latest !== undefined);
  return { offsets, document: latest.document };
}

/** Slides through the current edit: the document's slide list, then each slide's text boxes. */
function slidesOf(stream: Uint8Array, currentEdit: number): LegacySlide[] {
  const reader = records(stream);
  const { offsets, document } = persistOffsets(stream, reader, currentEdit);
  const documentAt = offsets.get(document);
  check(documentAt !== undefined);
  const container = reader.header(documentAt);
  check(container.type === record.document);
  const slides: (LegacySlide & { persist: number })[] = [];
  let textType = -1;
  // Instance 0 lists the slides; 1 and 2 list masters and notes.
  const lists = [...reader.children(container)].filter(
    (each) => each.type === record.slideListWithText && each.instance === 0,
  );
  for (const each of lists.flatMap((list) => [...reader.children(list)])) {
    if (each.type === record.slidePersist) {
      slides.push({
        persist: reader.view.getUint32(each.start, true),
        title: null,
        paragraphs: [],
      });
      textType = -1;
    } else if (each.type === record.textHeader)
      textType = reader.view.getUint32(each.start, true);
    else {
      const slide = slides.at(-1);
      if (slide !== undefined) take(slide, textType, text(stream, each));
    }
  }
  // Text boxes that are not placeholders keep their text in the slide's own drawing.
  for (const slide of slides) {
    const at = offsets.get(slide.persist);
    if (at === undefined) continue;
    const container = reader.header(at);
    if (container.type !== record.slide) continue;
    let boxType = -1;
    for (const { record: each, path } of reader.walk(container)) {
      if (!path.includes(record.clientTextbox)) continue;
      if (each.type === record.textHeader)
        boxType = reader.view.getUint32(each.start, true);
      else take(slide, boxType, text(stream, each));
    }
  }
  return slides.map(({ title, paragraphs }) => ({ title, paragraphs }));
}

/**
 * Every text atom outside masters, notes and handouts, in the order stored, as one slide: for
 * a presentation whose edits cannot be followed.
 */
function flat(stream: Uint8Array): LegacySlide[] {
  const reader = records(stream);
  const skipped = new Set<number>([
    record.mainMaster,
    record.notes,
    record.handout,
  ]);
  const found: string[] = [];
  for (const { record: each, path } of reader.walk({
    start: 0,
    end: stream.length,
  })) {
    if (path.some((type) => skipped.has(type))) continue;
    const value = text(stream, each);
    if (value !== null) found.push(...paragraphs(value));
  }
  return [{ title: null, paragraphs: found }];
}

function read(bytes: Uint8Array): LegacySlides {
  try {
    const file = CompoundFile.read(bytes, [
      "PowerPoint Document",
      "Current User",
    ]);
    if (file.type !== "ready") return file;
    const stream = file.streams.get("PowerPoint Document");
    check(stream !== undefined);
    const user = file.streams.get("Current User");
    const userView = user && user.length >= 20 ? viewOf(user) : null;
    if (userView?.getUint32(12, true) === encryptedToken)
      return { type: "encrypted" };
    if (userView !== null)
      try {
        return {
          type: "ready",
          slides: slidesOf(stream, userView.getUint32(16, true)),
        };
      } catch (error) {
        if (!(error instanceof Damaged || error instanceof RangeError))
          throw error;
      }
    return { type: "ready", slides: flat(stream) };
  } catch (error) {
    if (error instanceof Damaged || error instanceof RangeError)
      return { type: "damaged" };
    throw error;
  }
}

export const LegacySlides = { read } as const;
