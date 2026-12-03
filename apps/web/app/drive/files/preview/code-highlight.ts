import { FileKind, type CodeLanguage } from "@/lib/file-kind";
import {
  TOKEN_STYLES,
  type HighlightRequest,
  type HighlightResponse,
} from "./highlight-protocol";

export type Tokens = Extract<HighlightResponse, { type: "tokens" }>;

/** Colors paint through CSS Custom Highlights: no element per token. */
export const highlightSupported = () =>
  typeof CSS !== "undefined" && "highlights" in CSS;

/** The part of a worker the highlighter talks to, so a test can stand in for one. */
export type HighlightPort = {
  postMessage(request: HighlightRequest): void;
  terminate(): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<HighlightResponse>) => void,
  ): void;
  addEventListener(type: "error" | "messageerror", listener: () => void): void;
};

/** How long the job at the head of the queue may take before its worker is replaced. */
export const HIGHLIGHT_DEADLINE = 10_000;

/**
 * A tokenizer on a worker of its own, started on first use. Jobs run in order; each in turn
 * has `deadline` to answer. A job past it, or a worker that fails, settles every caller still
 * waiting with null, so their text stays plain, and the next job starts a new worker.
 */
export function createHighlighter(
  start: () => HighlightPort,
  deadline = HIGHLIGHT_DEADLINE,
) {
  let port: HighlightPort | null = null;
  let nextId = 1;
  const waiting = new Map<number, (tokens: Tokens | null) => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fail = () => {
    clearTimeout(timer);
    port?.terminate();
    port = null;
    const pending = [...waiting.values()];
    waiting.clear();
    for (const settle of pending) settle(null);
  };
  /** Gives the job now at the head of the queue its own deadline. */
  const arm = () => {
    clearTimeout(timer);
    if (waiting.size > 0) timer = setTimeout(fail, deadline);
  };
  const open = () => {
    const created = start();
    created.addEventListener("message", (event) => {
      if (port !== created) return;
      const settle = waiting.get(event.data.id);
      waiting.delete(event.data.id);
      settle?.(event.data.type === "tokens" ? event.data : null);
      arm();
    });
    const failed = () => {
      if (port === created) fail();
    };
    created.addEventListener("error", failed);
    created.addEventListener("messageerror", failed);
    return created;
  };
  /** Tokenize off the main thread. Resolves null when highlighting failed or took too long. */
  return (text: string, language: CodeLanguage) => {
    port ??= open();
    const active = port;
    const id = nextId++;
    const request: HighlightRequest = { id, text, language };
    return new Promise<Tokens | null>((resolve) => {
      waiting.set(id, resolve);
      if (waiting.size === 1) arm();
      active.postMessage(request);
    });
  };
}

export const tokenizeCode = createHighlighter(
  () =>
    new Worker(new URL("./highlight.worker.ts", import.meta.url), {
      type: "module",
    }),
);

/** Every mounted view's ranges, merged into one Highlight per token type. */
const owners = new Map<symbol, Map<number, Range[]>>();

function publish() {
  for (const [type, style] of Object.entries(TOKEN_STYLES)) {
    const ranges: Range[] = [];
    for (const groups of owners.values())
      for (const range of groups.get(Number(type)) ?? []) ranges.push(range);
    if (ranges.length) CSS.highlights.set(style.name, new Highlight(...ranges));
    else CSS.highlights.delete(style.name);
  }
}

/** The most token ranges painted at once: a single line megabytes long paints its start only. */
export const MAX_PAINTED = 20_000;

/**
 * The tokens to paint for [from, to): the indexes of the first token ending after `from`, and
 * past the last starting before `to`, at most `MAX_PAINTED` apart.
 */
export function tokenWindow(
  tokens: Pick<Tokens, "starts" | "ends">,
  from: number,
  to: number,
): [number, number] {
  let low = 0;
  let high = tokens.ends.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tokens.ends[middle] <= from) low = middle + 1;
    else high = middle;
  }
  const limit = Math.min(tokens.starts.length, low + MAX_PAINTED);
  let end = low;
  while (end < limit && tokens.starts[end] < to) end++;
  return [low, end];
}

/** Paint tokens whose start lies in [from, to) of a single text node, up to `MAX_PAINTED`. */
export function paintTokens(
  owner: symbol,
  node: Text,
  tokens: Tokens,
  from: number,
  to: number,
) {
  const groups = new Map<number, Range[]>();
  const [first, end] = tokenWindow(tokens, from, to);
  for (let i = first; i < end; i++) {
    const range = new Range();
    range.setStart(node, tokens.starts[i]);
    range.setEnd(node, Math.min(tokens.ends[i], node.length));
    const list = groups.get(tokens.types[i]);
    if (list) list.push(range);
    else groups.set(tokens.types[i], [range]);
  }
  owners.set(owner, groups);
  publish();
}

export function clearTokens(owner: symbol) {
  if (owners.delete(owner)) publish();
}

export const highlightStyles = Object.values(TOKEN_STYLES)
  .map(({ name, color }) => `::highlight(${name}){color:${color}}`)
  .join("");

const fenceNames: Record<string, CodeLanguage> = {
  bash: "shell",
  c: "c",
  "c#": "csharp",
  "c++": "cpp",
  console: "shell",
  cpp: "cpp",
  csharp: "csharp",
  css: "css",
  go: "go",
  golang: "go",
  html: "html",
  java: "java",
  javascript: "javascript",
  json: "json",
  kotlin: "kotlin",
  lua: "lua",
  php: "php",
  powershell: "powershell",
  python: "python",
  ruby: "ruby",
  rust: "rust",
  shell: "shell",
  sql: "sql",
  swift: "swift",
  terraform: "hcl",
  toml: "toml",
  typescript: "typescript",
  xml: "xml",
  yaml: "yaml",
};

/** Language for a Markdown fence such as ```ts, or undefined when unknown. */
export function languageForFence(fence: string | undefined) {
  const name = fence?.trim().toLowerCase().split(/\s/)[0];
  if (!name) return undefined;
  const kind = FileKind.of(`fence.${name}`);
  return fenceNames[name] ?? (kind.type === "code" ? kind.language : undefined);
}
