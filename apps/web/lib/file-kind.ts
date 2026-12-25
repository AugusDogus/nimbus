/**
 * What a file is, decided from its name, or from its first bytes when the name says nothing.
 * Every preview, thumbnail and served Content-Type derives from this module so the client and
 * server agree. Text-like kinds are always served as text/plain: the browser never renders user
 * markup itself.
 */
export type CodeLanguage =
  | "c"
  | "cpp"
  | "csharp"
  | "css"
  | "diff"
  | "go"
  | "graphql"
  | "hcl"
  | "html"
  | "java"
  | "javascript"
  | "json"
  | "kotlin"
  | "lua"
  | "php"
  | "powershell"
  | "python"
  | "ruby"
  | "rust"
  | "shell"
  | "sql"
  | "swift"
  | "toml"
  | "typescript"
  | "xml"
  | "yaml";

/** Office documents, read and drawn in the browser from their own bytes. */
export type OfficeFormat =
  | "doc"
  | "docx"
  | "odt"
  | "rtf"
  | "xlsx"
  | "xlsm"
  | "xls"
  | "ods"
  | "ppt"
  | "pptx"
  | "odp";

const officeMime: Record<OfficeFormat, string> = {
  doc: "application/msword",
  ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odp: "application/vnd.oasis.opendocument.presentation",
};
/**
 * How an archive is read: a container of many entries, listed by bsdtar, or one file compressed
 * on its own (`gzip` to `bzip2`), whose header names what it holds.
 */
export type ArchiveFormat =
  | "zip"
  | "tar"
  | "7z"
  | "rar"
  | "iso"
  | "cab"
  | "gzip"
  | "zstd"
  | "xz"
  | "bzip2";

/**
 * Books the reader opens: EPUB, read from byte ranges of the file, and Kindle's MOBI and AZW3
 * (KF8), read whole.
 */
export type BookFormat = "epub" | "mobi" | "azw3";

const bookMime: Record<BookFormat, string> = {
  epub: "application/epub+zip",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.mobi8-ebook",
};

export type FileKind =
  | { type: "image"; mime: string }
  | { type: "video"; mime: string }
  | { type: "audio"; mime: string }
  | { type: "pdf" }
  /** A book, read in the browser by the book reader. */
  | { type: "book"; format: BookFormat }
  | { type: "font"; mime: string }
  | { type: "office"; format: OfficeFormat }
  | { type: "markdown" }
  | { type: "table"; delimiter: "," | "\t" }
  | { type: "code"; language: CodeLanguage }
  | { type: "text" }
  /**
   * Text from DOS, such as .nfo release notes: in code page 437 unless it is valid UTF-8, and
   * drawn in fixed columns, as its box-drawing art needs.
   */
  | { type: "dos-text" }
  /** The name says nothing about it, so its first bytes decide: see `FileKind.sniff`. */
  | { type: "unknown" }
  | { type: "archive"; format: ArchiveFormat }
  /** Bytes with no viewer of their own: shown as what they likely are, with a hex view. */
  | { type: "binary" }
  /** A SQLite database, or a file named like one: its tables read on the server when it is. */
  | { type: "database" }
  /** Video or audio browsers do not play, sent as bytes for download like any unknown file. */
  | { type: "unplayable"; media: "video" | "audio" }
  | { type: "other" };

const image = (mime: string): FileKind => ({ type: "image", mime });
const video = (mime: string): FileKind => ({ type: "video", mime });
const audio = (mime: string): FileKind => ({ type: "audio", mime });
const font = (mime: string): FileKind => ({ type: "font", mime });
const code = (language: CodeLanguage): FileKind => ({ type: "code", language });
const text: FileKind = { type: "text" };
const archive = (format: ArchiveFormat): FileKind => ({
  type: "archive",
  format,
});
const binary: FileKind = { type: "binary" };
const database: FileKind = { type: "database" };
const unplayable = (media: "video" | "audio"): FileKind => ({
  type: "unplayable",
  media,
});

const byExtension: Record<string, FileKind> = {
  png: image("image/png"),
  apng: image("image/apng"),
  jpg: image("image/jpeg"),
  jpeg: image("image/jpeg"),
  gif: image("image/gif"),
  webp: image("image/webp"),
  avif: image("image/avif"),
  tif: image("image/tiff"),
  tiff: image("image/tiff"),
  bmp: image("image/bmp"),
  ico: image("image/x-icon"),
  svg: image("image/svg+xml"),
  mp4: video("video/mp4"),
  m4v: video("video/mp4"),
  mov: video("video/quicktime"),
  webm: video("video/webm"),
  mkv: video("video/x-matroska"),
  ogv: video("video/ogg"),
  mp3: audio("audio/mpeg"),
  m4a: audio("audio/mp4"),
  // Audiobooks: MPEG-4 audio with chapters.
  m4b: audio("audio/mp4"),
  aac: audio("audio/aac"),
  flac: audio("audio/flac"),
  wav: audio("audio/wav"),
  ogg: audio("audio/ogg"),
  oga: audio("audio/ogg"),
  opus: audio("audio/ogg"),
  weba: audio("audio/webm"),
  pdf: { type: "pdf" },
  epub: { type: "book", format: "epub" },
  mobi: { type: "book", format: "mobi" },
  azw3: { type: "book", format: "azw3" },
  ttf: font("font/ttf"),
  otf: font("font/otf"),
  woff: font("font/woff"),
  woff2: font("font/woff2"),
  doc: { type: "office", format: "doc" },
  docx: { type: "office", format: "docx" },
  xlsx: { type: "office", format: "xlsx" },
  xlsm: { type: "office", format: "xlsm" },
  xls: { type: "office", format: "xls" },
  ods: { type: "office", format: "ods" },
  odt: { type: "office", format: "odt" },
  rtf: { type: "office", format: "rtf" },
  ppt: { type: "office", format: "ppt" },
  // A presentation saved to open as a show.
  pps: { type: "office", format: "ppt" },
  pptx: { type: "office", format: "pptx" },
  odp: { type: "office", format: "odp" },
  md: { type: "markdown" },
  markdown: { type: "markdown" },
  csv: { type: "table", delimiter: "," },
  tsv: { type: "table", delimiter: "\t" },
  c: code("c"),
  h: code("c"),
  // Objective-C, Metal and module maps read well as C and C++.
  m: code("c"),
  pch: code("c"),
  modulemap: code("c"),
  idl: code("c"),
  rc: code("c"),
  strings: code("c"),
  pbxproj: code("c"),
  cc: code("cpp"),
  cpp: code("cpp"),
  hpp: code("cpp"),
  hh: code("cpp"),
  hxx: code("cpp"),
  cxx: code("cpp"),
  mm: code("cpp"),
  metal: code("cpp"),
  cs: code("csharp"),
  css: code("css"),
  go: code("go"),
  graphql: code("graphql"),
  gql: code("graphql"),
  hcl: code("hcl"),
  tf: code("hcl"),
  tfvars: code("hcl"),
  diff: code("diff"),
  patch: code("diff"),
  htm: code("html"),
  html: code("html"),
  xhtml: code("html"),
  // Templates are markup with placeholders.
  hbs: code("html"),
  handlebars: code("html"),
  mustache: code("html"),
  jst: code("html"),
  tpl: code("html"),
  ejs: code("html"),
  java: code("java"),
  js: code("javascript"),
  cjs: code("javascript"),
  mjs: code("javascript"),
  jsx: code("javascript"),
  pegjs: code("javascript"),
  // Jest snapshots are JavaScript modules.
  snap: code("javascript"),
  json: code("json"),
  jsonc: code("json"),
  json5: code("json"),
  jsonl: code("json"),
  ndjson: code("json"),
  map: code("json"),
  tsbuildinfo: code("json"),
  webmanifest: code("json"),
  geojson: code("json"),
  ipynb: code("json"),
  // Gradle module metadata.
  module: code("json"),
  // Tool settings, named as dotfiles such as .eslintrc.
  eslintrc: code("json"),
  babelrc: code("json"),
  nycrc: code("json"),
  jshintrc: code("json"),
  prettierrc: code("json"),
  kt: code("kotlin"),
  kts: code("kotlin"),
  gradle: code("kotlin"),
  lua: code("lua"),
  php: code("php"),
  ps1: code("powershell"),
  psm1: code("powershell"),
  psd1: code("powershell"),
  py: code("python"),
  // GYP build files are Python literals.
  gyp: code("python"),
  gypi: code("python"),
  rb: code("ruby"),
  podspec: code("ruby"),
  gemspec: code("ruby"),
  rake: code("ruby"),
  // Comments, strings and keywords close to Ruby's.
  coffee: code("ruby"),
  rs: code("rust"),
  sh: code("shell"),
  bash: code("shell"),
  zsh: code("shell"),
  command: code("shell"),
  // Git hook samples.
  sample: code("shell"),
  bat: code("shell"),
  cmd: code("shell"),
  // Build scripts with shell-like comments, variables and strings.
  cmake: code("shell"),
  mk: code("shell"),
  mak: code("shell"),
  pro: code("shell"),
  pri: code("shell"),
  sql: code("sql"),
  swift: code("swift"),
  toml: code("toml"),
  // Key and value settings read well as TOML.
  ini: code("toml"),
  url: code("toml"),
  properties: code("toml"),
  editorconfig: code("toml"),
  ts: code("typescript"),
  mts: code("typescript"),
  cts: code("typescript"),
  tsx: code("typescript"),
  // Flow declarations are typed JavaScript, close to TypeScript.
  flow: code("typescript"),
  xml: code("xml"),
  xsd: code("xml"),
  xsl: code("xml"),
  xslt: code("xml"),
  xaml: code("xml"),
  plist: code("xml"),
  bplist: code("xml"),
  xcprivacy: code("xml"),
  storyboard: code("xml"),
  xib: code("xml"),
  pom: code("xml"),
  iml: code("xml"),
  csproj: code("xml"),
  vcxproj: code("xml"),
  props: code("xml"),
  targets: code("xml"),
  filters: code("xml"),
  nuspec: code("xml"),
  nzb: code("xml"),
  rss: code("xml"),
  atom: code("xml"),
  gpx: code("xml"),
  kml: code("xml"),
  yml: code("yaml"),
  yaml: code("yaml"),
  "clang-format": code("yaml"),
  txt: text,
  log: text,
  conf: text,
  cfg: text,
  env: text,
  srt: text,
  vtt: text,
  nfo: { type: "dos-text" },
  diz: { type: "dos-text" },
  sha1: text,
  sha256: text,
  sha512: text,
  md5: text,
  sfv: text,
  cue: text,
  s: text,
  asm: text,
  def: text,
  sln: text,
  bnf: text,
  peg: text,
  nix: text,
  lock: text,
  gitignore: text,
  npmignore: text,
  eslintignore: text,
  prettierignore: text,
  dockerignore: text,
  gitattributes: text,
  gitkeep: text,
  nvmrc: text,
  yarnrc: text,
  npmrc: text,
  htaccess: text,
  zip: archive("zip"),
  jar: archive("zip"),
  war: archive("zip"),
  aar: archive("zip"),
  apk: archive("zip"),
  tar: archive("tar"),
  tgz: archive("tar"),
  tbz2: archive("tar"),
  txz: archive("tar"),
  tzst: archive("tar"),
  "7z": archive("7z"),
  rar: archive("rar"),
  iso: archive("iso"),
  cab: archive("cab"),
  gz: archive("gzip"),
  zst: archive("zstd"),
  xz: archive("xz"),
  bz2: archive("bzip2"),
  avi: unplayable("video"),
  wmv: unplayable("video"),
  asf: unplayable("video"),
  flv: unplayable("video"),
  bik: unplayable("video"),
  swf: unplayable("video"),
  wma: unplayable("audio"),
  bin: binary,
  exe: binary,
  dll: binary,
  so: binary,
  dylib: binary,
  node: binary,
  wasm: binary,
  class: binary,
  dex: binary,
  pyc: binary,
  metallib: binary,
  sqlite: database,
  sqlite3: database,
  db: database,
  db3: database,
  boltdb: binary,
  rvz: binary,
  wbfs: binary,
  gcm: binary,
  rpf: binary,
  iwd: binary,
  pack: binary,
  idx: binary,
  dmg: binary,
  img: binary,
  msi: binary,
};

/** Tarballs named with two extensions, such as `.tar.gz`. */
const compressedTar = /\.tar\.(?:gz|bz2|xz|zst|lz4|lzma)$/;

const byName: Record<string, FileKind> = {
  dockerfile: code("shell"),
  makefile: code("shell"),
  "cmakelists.txt": code("shell"),
  gemfile: code("ruby"),
  podfile: code("ruby"),
  rakefile: code("ruby"),
  "cargo.lock": code("toml"),
  ".ds_store": binary,
  license: text,
};

const unknown: FileKind = { type: "unknown" };

/** What a file whose first bytes are not text is. */
const notText: FileKind = binary;

/** A suffix that marks a copy of a file, such as .bak-20261112, .old, .1 or ~. */
const copySuffix = /(?:\.(?:bak(?:[-_]\w+|\d+)?|backup|old|orig|\d+)|~)$/;

/** How many leading bytes decide what an unknown file is. */
const SNIFF_BYTES = 4096;

const isControl = (byte: number) =>
  (byte < 0x20 &&
    // Tab, line feed, form feed, carriage return and escape (in colored logs) occur in text.
    byte !== 0x09 &&
    byte !== 0x0a &&
    byte !== 0x0c &&
    byte !== 0x0d &&
    byte !== 0x1b) ||
  byte === 0x7f;

/**
 * Whether a file's first bytes read as text: UTF-16 with a byte order mark, or valid UTF-8 (a
 * character cut off at the end is fine) with no NUL and at most one control character in 50.
 */
function looksLikeText(head: Uint8Array) {
  if (
    (head[0] === 0xff && head[1] === 0xfe) ||
    (head[0] === 0xfe && head[1] === 0xff)
  )
    return true;
  let controls = 0;
  for (const byte of head) {
    if (byte === 0) return false;
    if (isControl(byte)) controls++;
  }
  if (controls * 50 > head.length) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** The kind `kinds` itself lists: a file named `constructor` must not find Object.prototype's. */
const named = (kinds: Record<string, FileKind>, key: string) =>
  Object.hasOwn(kinds, key) ? kinds[key] : undefined;

function ofExtension(lower: string): FileKind {
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return unknown;
  const kind = named(byExtension, lower.slice(dot + 1)) ?? unknown;
  // A dotfile such as .eslintrc names its format. Only text formats count: a file named .png is
  // a hidden file, not a picture.
  if (dot === 0) return FileKind.isText(kind) ? kind : unknown;
  return kind;
}

export const FileKind = {
  /** What a file is from its name; a copy such as config.json.bak-1 is what its original is. */
  of(name: string): FileKind {
    const lower = name.toLowerCase();
    const kind =
      named(byName, lower) ??
      (compressedTar.test(lower) ? archive("tar") : ofExtension(lower));
    if (kind.type !== "unknown") return kind;
    const original = lower.replace(copySuffix, "");
    return original !== lower && original !== "" ? FileKind.of(original) : kind;
  },
  sniffBytes: SNIFF_BYTES,
  /**
   * The kind of a file from its first `sniffBytes` bytes (all of them, for a shorter file), for
   * one whose name says nothing: plain text, or `notText`. Other kinds are returned as they are.
   * The server decides this as it serves a preview; the client reads its decision from the
   * Content-Type.
   */
  sniff(kind: FileKind, head: Uint8Array): FileKind {
    if (kind.type !== "unknown") return kind;
    return looksLikeText(head.subarray(0, SNIFF_BYTES)) ? text : notText;
  },
  /** What a file the server found not to be text is. */
  notText,
  /** Kinds read as UTF-8 text and shown in the text viewer or editor. */
  isText(kind: FileKind) {
    return (
      kind.type === "markdown" ||
      kind.type === "table" ||
      kind.type === "code" ||
      kind.type === "text" ||
      kind.type === "dos-text"
    );
  },
  /** Content-Type for inline previews. Anything unknown downloads as bytes. */
  previewContentType(kind: FileKind) {
    switch (kind.type) {
      case "image":
      case "video":
      case "audio":
      case "font":
        return kind.mime;
      case "pdf":
        return "application/pdf";
      case "book":
        return bookMime[kind.format];
      case "office":
        return officeMime[kind.format];
      case "markdown":
      case "table":
      case "code":
      case "text":
      case "dos-text":
        return "text/plain; charset=utf-8";
      // Undecided until the first bytes are read: served as bytes.
      case "unknown":
      case "archive":
      case "binary":
      case "database":
      case "unplayable":
      case "other":
        return "application/octet-stream";
    }
  },
} as const;
