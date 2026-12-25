/**
 * What a file most likely is, from its first bytes and then its name. Files are hostile and
 * names lie, so the bytes decide where they can; the name only tells apart formats that share
 * a container, such as a JAR and a ZIP, or names what has no signature.
 */
export type SignatureId =
  | "zip"
  | "gzip"
  | "xz"
  | "zstd"
  | "bzip2"
  | "lz4"
  | "7z"
  | "rar"
  | "cab"
  | "tar"
  | "iso9660"
  | "rvz"
  | "wia"
  | "wbfs"
  | "gamecube"
  | "wii"
  | "pe"
  | "elf"
  | "mach-o"
  | "java-class"
  | "dex"
  | "wasm"
  | "sqlite"
  | "bolt"
  | "ds-store"
  | "metallib"
  | "git-pack"
  | "git-index"
  | "rage-package"
  | "ole"
  | "ar"
  | "bink"
  | "swf"
  | "flv"
  | "avi"
  | "asf"
  | "wav"
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "pdf"
  | "mp4"
  | "matroska"
  | "ogg"
  | "mp3"
  | "flac"
  | "unknown";

export type FileSignature = { id: SignatureId; label: string };

/** Bytes a signature can sit at: ISO 9660 names itself at 32 KB in. */
const headBytes = 32_774;

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

const at = (bytes: Uint8Array, offset: number, expected: readonly number[]) =>
  bytes.length >= offset + expected.length &&
  expected.every((byte, index) => bytes[offset + index] === byte);

const view = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A Windows PE image is a DLL when its COFF header says so. */
function peIsLibrary(bytes: Uint8Array) {
  if (bytes.length < 0x40) return false;
  const pe = view(bytes).getUint32(0x3c, true);
  if (pe + 24 > bytes.length || !at(bytes, pe, [0x50, 0x45, 0, 0]))
    return false;
  return (view(bytes).getUint16(pe + 22, true) & 0x2000) !== 0;
}

/**
 * `CA FE BA BE` starts both Java classes and universal Mach-O binaries. A class's version
 * follows (major 45 or later); a universal binary's count of architectures, a handful.
 */
const isJavaClass = (bytes: Uint8Array) =>
  bytes.length >= 8 && view(bytes).getUint32(4) >= 45;

type Rule = { id: SignatureId; test: (bytes: Uint8Array) => boolean };

const rule = (
  id: SignatureId,
  offset: number,
  magic: readonly number[] | string,
): Rule => ({
  id,
  test: (bytes) =>
    at(bytes, offset, typeof magic === "string" ? ascii(magic) : magic),
});

const riff = (id: SignatureId, form: string): Rule => ({
  id,
  test: (bytes) => at(bytes, 0, ascii("RIFF")) && at(bytes, 8, ascii(form)),
});

const rules: readonly Rule[] = [
  rule("zip", 0, [0x50, 0x4b, 0x03, 0x04]),
  rule("zip", 0, [0x50, 0x4b, 0x05, 0x06]),
  rule("zip", 0, [0x50, 0x4b, 0x07, 0x08]),
  rule("gzip", 0, [0x1f, 0x8b]),
  rule("xz", 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
  rule("zstd", 0, [0x28, 0xb5, 0x2f, 0xfd]),
  rule("bzip2", 0, "BZh"),
  rule("lz4", 0, [0x04, 0x22, 0x4d, 0x18]),
  rule("7z", 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
  rule("rar", 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]),
  rule("cab", 0, "MSCF"),
  rule("tar", 257, "ustar"),
  rule("iso9660", 32_769, "CD001"),
  rule("rvz", 0, [0x52, 0x56, 0x5a, 0x01]),
  rule("wia", 0, [0x57, 0x49, 0x41, 0x01]),
  rule("wbfs", 0, "WBFS"),
  rule("gamecube", 0x1c, [0xc2, 0x33, 0x9f, 0x3d]),
  rule("wii", 0x18, [0x5d, 0x1c, 0x9e, 0xa3]),
  rule("pe", 0, "MZ"),
  rule("elf", 0, [0x7f, 0x45, 0x4c, 0x46]),
  rule("mach-o", 0, [0xfe, 0xed, 0xfa, 0xce]),
  rule("mach-o", 0, [0xfe, 0xed, 0xfa, 0xcf]),
  rule("mach-o", 0, [0xce, 0xfa, 0xed, 0xfe]),
  rule("mach-o", 0, [0xcf, 0xfa, 0xed, 0xfe]),
  {
    id: "java-class",
    test: (bytes) =>
      at(bytes, 0, [0xca, 0xfe, 0xba, 0xbe]) && isJavaClass(bytes),
  },
  rule("mach-o", 0, [0xca, 0xfe, 0xba, 0xbe]),
  rule("dex", 0, "dex\n"),
  rule("wasm", 0, [0x00, 0x61, 0x73, 0x6d]),
  rule("sqlite", 0, "SQLite format 3\0"),
  rule("bolt", 16, [0xed, 0xda, 0x0c, 0xed]),
  rule("ds-store", 0, [0x00, 0x00, 0x00, 0x01, 0x42, 0x75, 0x64, 0x31]),
  rule("metallib", 0, "MTLB"),
  rule("git-pack", 0, "PACK"),
  rule("git-index", 0, [0xff, 0x74, 0x4f, 0x63]),
  rule("rage-package", 0, "RPF"),
  rule("rage-package", 0, "7FPR"),
  rule("ole", 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  rule("ar", 0, "!<arch>\n"),
  rule("bink", 0, "BIK"),
  rule("bink", 0, "KB2"),
  rule("swf", 0, "FWS"),
  rule("swf", 0, "CWS"),
  rule("swf", 0, "ZWS"),
  rule("flv", 0, "FLV"),
  riff("avi", "AVI "),
  riff("wav", "WAVE"),
  riff("webp", "WEBP"),
  rule(
    "asf",
    0,
    [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa],
  ),
  rule("png", 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  rule("jpeg", 0, [0xff, 0xd8, 0xff]),
  rule("gif", 0, "GIF8"),
  rule("pdf", 0, "%PDF-"),
  rule("mp4", 4, "ftyp"),
  rule("matroska", 0, [0x1a, 0x45, 0xdf, 0xa3]),
  rule("ogg", 0, "OggS"),
  rule("mp3", 0, "ID3"),
  rule("flac", 0, "fLaC"),
];

const labels: Record<Exclude<SignatureId, "unknown">, string> = {
  zip: "ZIP archive",
  gzip: "Gzip-compressed file",
  xz: "XZ-compressed file",
  zstd: "Zstandard-compressed file",
  bzip2: "Bzip2-compressed file",
  lz4: "LZ4-compressed file",
  "7z": "7-Zip archive",
  rar: "RAR archive",
  cab: "Windows cabinet (CAB)",
  tar: "Tar archive",
  iso9660: "Disc image (ISO 9660)",
  rvz: "GameCube/Wii disc image (RVZ)",
  wia: "GameCube/Wii disc image (WIA)",
  wbfs: "Wii disc image (WBFS)",
  gamecube: "GameCube disc image",
  wii: "Wii disc image",
  pe: "Windows executable",
  elf: "Linux executable (ELF)",
  "mach-o": "macOS executable (Mach-O)",
  "java-class": "Java class file",
  dex: "Android Dalvik bytecode (DEX)",
  wasm: "WebAssembly module",
  sqlite: "SQLite database",
  bolt: "Bolt database",
  "ds-store": "macOS folder settings (.DS_Store)",
  metallib: "Metal shader library",
  "git-pack": "Git pack file",
  "git-index": "Git pack index",
  "rage-package": "RAGE game package (RPF)",
  ole: "Microsoft compound file",
  ar: "Unix archive (ar)",
  bink: "Bink video",
  swf: "Flash movie (SWF)",
  flv: "Flash video (FLV)",
  avi: "AVI video",
  asf: "Windows Media file (ASF)",
  wav: "WAV audio",
  png: "PNG image",
  jpeg: "JPEG image",
  gif: "GIF image",
  webp: "WebP image",
  pdf: "PDF document",
  mp4: "MP4 or QuickTime media",
  matroska: "Matroska or WebM media",
  ogg: "Ogg media",
  mp3: "MP3 audio",
  flac: "FLAC audio",
};

/** Names for formats a container's name tells apart, or that have no signature to read. */
const byExtension: Record<string, string> = {
  jar: "Java archive (JAR)",
  war: "Java web archive (WAR)",
  aar: "Android library (AAR)",
  apk: "Android app package (APK)",
  iwd: "Game data archive (IWD)",
  dll: "Windows library (DLL)",
  node: "Node.js native module",
  so: "Shared library",
  dylib: "macOS shared library",
  wmv: "Windows Media video",
  wma: "Windows Media audio",
  msi: "Windows installer package",
  pyc: "Python bytecode",
  dmg: "macOS disk image",
  img: "Disk image",
  bin: "Binary data",
  pack: "Data pack",
  idx: "Index file",
};

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/** Container formats whose name says more than their bytes. */
const refinedByName: ReadonlySet<SignatureId> = new Set([
  "zip",
  "pe",
  "elf",
  "mach-o",
  "asf",
  "ole",
]);

function label(id: SignatureId, name: string) {
  const extension = extensionOf(name);
  // Only its own keys: a file named `a.constructor` must not find Object.prototype's.
  const named = Object.hasOwn(byExtension, extension)
    ? byExtension[extension]
    : undefined;
  if (id === "unknown") return named ?? "Binary data";
  return refinedByName.has(id) && named ? named : labels[id];
}

export const FileSignature = {
  /** How many leading bytes `identify` needs to see every signature it knows. */
  headBytes,
  /** What `head`, the file's first bytes, most likely belongs to, as a short phrase. */
  identify(head: Uint8Array, name: string): FileSignature {
    const id = rules.find((candidate) => candidate.test(head))?.id ?? "unknown";
    const named = label(id, name);
    // A DLL named like a program is still a library; its own header says so.
    return id === "pe" && named === labels.pe && peIsLibrary(head)
      ? { id, label: "Windows library (DLL)" }
      : { id, label: named };
  },
} as const;
