/**
 * Opens the Kindle book on stdin as the reader does, in a process of its own, for
 * foliate-mobi.test.ts, which kills it if it never ends. The first argument says what to do
 * once it is open: `open` nothing more, `sections` load every page, `cover` load the cover,
 * `closed` close it and then load every page. `aborted` opens it with its signal aborted.
 * Prints how that ended as one line of JSON, with the text of every page parsed: `resolved`,
 * `rejected` with the error, `protected` when the reader refused it as copy-protected, or
 * `too-large` when its MOBI 6 text is larger than the reader opens.
 *
 * Foliate shapes pages with the DOM, which Bun lacks. The stand-ins below only keep the text they
 * are given, so only the book's binary records are read and decoded, which is what these tests
 * are about.
 */
import { KindleFile } from "./kindle-file";

const parsed: string[] = [];

class Page {
  documentElement = { namespaceURI: "http://www.w3.org/1999/xhtml" };
  head = { append: () => undefined };
  querySelector = () => null;
  querySelectorAll = () => [];
  getElementsByTagName = () => [];
  getElementsByTagNameNS = () => [];
  createElement = () => ({ append: () => undefined });
  createTextNode = () => ({});
}

Object.assign(globalThis, {
  DOMParser: class {
    parseFromString = (source: string) => {
      parsed.push(source);
      return new Page();
    };
  },
  XMLSerializer: class {
    serializeToString = () => "";
  },
  document: { createElement: () => ({ innerHTML: "", value: "" }) },
});

const action = process.argv[2] ?? "open";
const bytes = await Bun.stdin.bytes();

async function run() {
  const controller = new AbortController();
  if (action === "aborted") controller.abort();
  const decoded = await KindleFile.decode(new Blob([bytes]), controller.signal);
  if (decoded.type === "protected" || decoded.type === "too-large")
    return decoded.type;
  const { book } = decoded;
  if (action === "closed") book.destroy();
  if (action === "sections" || action === "closed")
    for (const section of book.sections) await section.load?.();
  if (action === "cover") await book.getCover();
  book.destroy();
  return "resolved";
}

const text = () => parsed.join("");
await run().then(
  (ended) => console.log(JSON.stringify({ ended, text: text() })),
  (error: unknown) =>
    console.log(
      JSON.stringify({
        ended: "rejected",
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
        text: text(),
      }),
    ),
);
