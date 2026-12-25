import { describe, expect, it } from "bun:test";
import { FileKind, type CodeLanguage } from "./file-kind";
import { hasThumbnail, thumbnailExtensions } from "./thumbnail-kind";

describe("FileKind", () => {
  it("classifies by extension case-insensitively", () => {
    expect(FileKind.of("Photo.JPG")).toEqual({
      type: "image",
      mime: "image/jpeg",
    });
    expect(FileKind.of("notes.md").type).toBe("markdown");
    expect(FileKind.of("main.tsx")).toEqual({
      type: "code",
      language: "typescript",
    });
    expect(FileKind.of("Dockerfile")).toEqual({
      type: "code",
      language: "shell",
    });
  });

  it("reads tarballs by their two extensions and other archives by one", () => {
    expect(FileKind.of("Backup.TAR.GZ")).toEqual({
      type: "archive",
      format: "tar",
    });
    expect(FileKind.of("site.tar.zst")).toEqual({
      type: "archive",
      format: "tar",
    });
    expect(FileKind.of("notes.txt.gz")).toEqual({
      type: "archive",
      format: "gzip",
    });
    expect(FileKind.of("library.jar")).toEqual({
      type: "archive",
      format: "zip",
    });
    expect(FileKind.of("disc.iso")).toEqual({ type: "archive", format: "iso" });
  });

  it("names binaries and media browsers cannot play, served as bytes", () => {
    for (const name of ["tool.exe", "module.wasm", ".DS_Store"])
      expect(FileKind.of(name)).toEqual({ type: "binary" });
    for (const name of ["data.sqlite", "app.sqlite3", "cache.db", "a.db3"])
      expect(FileKind.of(name)).toEqual({ type: "database" });
    expect(FileKind.of("clip.avi")).toEqual({
      type: "unplayable",
      media: "video",
    });
    for (const name of ["clip.avi", "a.zip", "tool.exe", "data.sqlite"])
      expect(FileKind.previewContentType(FileKind.of(name))).toBe(
        "application/octet-stream",
      );
  });

  it("highlights JSON formats as JSON", () => {
    for (const name of [
      "app.js.map",
      "events.jsonl",
      "tsconfig.tsbuildinfo",
      "core-1.0.module",
      "site.webmanifest",
      "a.eslintrc",
    ])
      expect(FileKind.of(name)).toEqual({ type: "code", language: "json" });
  });

  it("highlights source files as their nearest language", () => {
    const cases: Record<string, CodeLanguage> = {
      "View.m": "c",
      "View.mm": "cpp",
      "Shaders.metal": "cpp",
      "module.modulemap": "c",
      "Localizable.strings": "c",
      "build.gradle": "kotlin",
      "settings.gradle.kts": "kotlin",
      "Lib.podspec": "ruby",
      "app.coffee": "ruby",
      "lib.js.flow": "typescript",
      "grammar.pegjs": "javascript",
      "view.test.ts.snap": "javascript",
      "page.hbs": "html",
      "row.jst": "html",
      "pom.xml": "xml",
      "lib-1.0.pom": "xml",
      "App.vcxproj.filters": "xml",
      "Info.plist": "xml",
      "PrivacyInfo.xcprivacy": "xml",
      "downloads.nzb": "xml",
      "fix.patch": "diff",
      "changes.diff": "diff",
      "schema.graphql": "graphql",
      "main.tf": "hcl",
      "setup.ps1": "powershell",
    };
    for (const [name, language] of Object.entries(cases))
      expect(FileKind.of(name)).toEqual({ type: "code", language });
  });

  it("leaves names without a known extension to their content", () => {
    for (const name of ["README", "notes.xyz", ".bashrc", ".png"])
      expect(FileKind.of(name).type).toBe("unknown");
    expect(FileKind.of(".gitignore").type).toBe("text");
  });

  it("reads a copy as what its original is", () => {
    expect(FileKind.of("config.json.bak-20261112")).toEqual({
      type: "code",
      language: "json",
    });
    expect(FileKind.of("app.log.1").type).toBe("text");
    expect(FileKind.of("notes.txt~").type).toBe("text");
    expect(FileKind.of("Budget.csv.old").type).toBe("table");
    expect(FileKind.of("settings.yml.bak.2").type).toBe("code");
    expect(FileKind.of("Dockerfile.orig")).toEqual(FileKind.of("Dockerfile"));
    expect(FileKind.of("photo.jpg.backup").type).toBe("image");
    // A copy of a file whose name says nothing, and names that only look like copies.
    for (const name of ["syslog.1", "notes.bak", "notes.bakery", "~", ".1"])
      expect(FileKind.of(name).type).toBe("unknown");
  });

  it("reads an unknown file as text from its first bytes", () => {
    const unknown = FileKind.of("README");
    const bytes = (...values: number[]) => new Uint8Array(values);
    const utf8 = new TextEncoder().encode(
      "Notes for Sam: café ✓\r\n\tindented\n",
    );
    expect(FileKind.sniff(unknown, utf8)).toEqual({ type: "text" });
    expect(FileKind.sniff(unknown, bytes())).toEqual({ type: "text" });
    // UTF-16 with a byte order mark, either order.
    expect(FileKind.sniff(unknown, bytes(0xff, 0xfe, 0x68, 0)).type).toBe(
      "text",
    );
    expect(FileKind.sniff(unknown, bytes(0xfe, 0xff, 0, 0x68)).type).toBe(
      "text",
    );
    // A multi-byte character cut off where the sniffed bytes end.
    expect(FileKind.sniff(unknown, utf8.subarray(0, 19)).type).toBe("text");
    // A colored log line's escape codes.
    expect(
      FileKind.sniff(unknown, bytes(0x1b, 0x5b, 0x33, 0x31, 0x6d)).type,
    ).toBe("text");
  });

  it("reads an unknown file as not text from its first bytes", () => {
    const unknown = FileKind.of("data");
    const ascii = (text: string) => new TextEncoder().encode(text);
    // A NUL byte, invalid UTF-8, and too many other control characters.
    expect(FileKind.sniff(unknown, ascii("ab\0cd"))).toBe(FileKind.notText);
    expect(FileKind.sniff(unknown, new Uint8Array([0x63, 0xe9, 0x20]))).toBe(
      FileKind.notText,
    );
    expect(FileKind.sniff(unknown, ascii(`${"a".repeat(40)}\x01\x02`))).toBe(
      FileKind.notText,
    );
    expect(FileKind.sniff(unknown, ascii(`${"a".repeat(100)}\x01`))).toEqual({
      type: "text",
    });
    // Only the first bytes count.
    const late = new Uint8Array(FileKind.sniffBytes + 1).fill(0x61);
    late[FileKind.sniffBytes] = 0;
    expect(FileKind.sniff(unknown, late).type).toBe("text");
  });

  it("keeps the kind a name gives whatever the bytes", () => {
    expect(FileKind.sniff(FileKind.of("a.png"), new Uint8Array([0]))).toEqual(
      FileKind.of("a.png"),
    );
  });

  it("reads a dotfile named after a text format as that format", () => {
    expect(FileKind.of(".eslintrc")).toEqual({
      type: "code",
      language: "json",
    });
    expect(FileKind.of(".editorconfig")).toEqual({
      type: "code",
      language: "toml",
    });
    expect(FileKind.of(".clang-format")).toEqual({
      type: "code",
      language: "yaml",
    });
    for (const name of [".npmignore", ".gitattributes", ".nvmrc", ".env"])
      expect(FileKind.of(name).type).toBe("text");
  });

  it("previews settings, checksums and build files as text", () => {
    const cases: Record<string, FileKind> = {
      "gradle.properties": { type: "code", language: "toml" },
      "Site.url": { type: "code", language: "toml" },
      "setup.ini": { type: "code", language: "toml" },
      "build.bat": { type: "code", language: "shell" },
      "run.cmd": { type: "code", language: "shell" },
      "start.command": { type: "code", language: "shell" },
      "pre-commit.sample": { type: "code", language: "shell" },
      "deps.cmake": { type: "code", language: "shell" },
      "CMakeLists.txt": { type: "code", language: "shell" },
      "rules.mk": { type: "code", language: "shell" },
      "app.pro": { type: "code", language: "shell" },
      "binding.gyp": { type: "code", language: "python" },
      Podfile: { type: "code", language: "ruby" },
      "files.sha256": { type: "text" },
      "files.md5": { type: "text" },
      "release.sfv": { type: "text" },
      "album.cue": { type: "text" },
      "start.s": { type: "text" },
      "exports.def": { type: "text" },
      "App.sln": { type: "text" },
      "flake.nix": { type: "text" },
      "yarn.lock": { type: "text" },
    };
    for (const [name, kind] of Object.entries(cases))
      expect(FileKind.of(name)).toEqual(kind);
  });

  it("serves every text-like kind as plain text, never as markup", () => {
    for (const name of [
      "page.html",
      "image.svg.txt",
      "release.nfo",
      "data.json",
      "readme.md",
      "table.csv",
      "feed.xml",
    ]) {
      const kind = FileKind.of(name);
      expect(FileKind.isText(kind)).toBe(true);
      expect(FileKind.previewContentType(kind)).toBe(
        "text/plain; charset=utf-8",
      );
    }
    expect(FileKind.previewContentType(FileKind.of("tool.exe"))).toBe(
      "application/octet-stream",
    );
    expect(FileKind.previewContentType(FileKind.of("README"))).toBe(
      "application/octet-stream",
    );
  });

  it("serves EPUB books inline as EPUB, for the reader and view-only links", () => {
    expect(FileKind.of("Novel.EPUB")).toEqual({
      type: "book",
      format: "epub",
    });
    expect(FileKind.previewContentType(FileKind.of("novel.epub"))).toBe(
      "application/epub+zip",
    );
  });

  it("serves MOBI and AZW3 books inline as their Kindle types", () => {
    expect(FileKind.of("Novel.MOBI")).toEqual({ type: "book", format: "mobi" });
    expect(FileKind.of("Novel.azw3")).toEqual({ type: "book", format: "azw3" });
    expect(FileKind.previewContentType(FileKind.of("novel.mobi"))).toBe(
      "application/x-mobipocket-ebook",
    );
    expect(FileKind.previewContentType(FileKind.of("novel.azw3"))).toBe(
      "application/vnd.amazon.mobi8-ebook",
    );
    // Older Kindle formats stay plain files.
    expect(FileKind.of("Novel.azw").type).not.toBe("book");
    expect(FileKind.of("Novel.prc").type).not.toBe("book");
  });

  it("plays audiobooks as MPEG-4 audio", () => {
    expect(FileKind.of("Chapter One.m4b")).toEqual({
      type: "audio",
      mime: "audio/mp4",
    });
  });

  it("serves fonts as fonts, for the specimen to load", () => {
    expect(FileKind.of("Sans-Bold.TTF")).toEqual({
      type: "font",
      mime: "font/ttf",
    });
    expect(FileKind.previewContentType(FileKind.of("a.woff2"))).toBe(
      "font/woff2",
    );
  });

  it("serves Word documents inline as themselves, for the browser to draw", () => {
    const kind = FileKind.of("Budget.DOCX");
    expect(kind).toEqual({ type: "office", format: "docx" });
    expect(FileKind.isText(kind)).toBe(false);
    expect(FileKind.previewContentType(kind)).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });

  it("serves spreadsheets inline as themselves", () => {
    expect(FileKind.of("Budget.xlsx")).toEqual({
      type: "office",
      format: "xlsx",
    });
    expect(FileKind.previewContentType(FileKind.of("Budget.ods"))).toBe(
      "application/vnd.oasis.opendocument.spreadsheet",
    );
    expect(FileKind.previewContentType(FileKind.of("Budget.xls"))).toBe(
      "application/vnd.ms-excel",
    );
  });

  it("serves slides and OpenDocument text inline as themselves", () => {
    expect(FileKind.of("Deck.pptx")).toEqual({
      type: "office",
      format: "pptx",
    });
    expect(FileKind.previewContentType(FileKind.of("Deck.odp"))).toBe(
      "application/vnd.oasis.opendocument.presentation",
    );
    expect(FileKind.previewContentType(FileKind.of("Notes.odt"))).toBe(
      "application/vnd.oasis.opendocument.text",
    );
    expect(FileKind.of("Notes.rtf")).toEqual({ type: "office", format: "rtf" });
    expect(FileKind.of("Notes.doc")).toEqual({ type: "office", format: "doc" });
    expect(FileKind.of("Show.pps")).toEqual({ type: "office", format: "ppt" });
    expect(FileKind.previewContentType(FileKind.of("Deck.ppt"))).toBe(
      "application/vnd.ms-powerpoint",
    );
  });

  it("knows nothing of names that match an object's built-in members", () => {
    for (const name of ["constructor", "a.constructor", "__proto__"])
      expect(FileKind.of(name).type).toBe("unknown");
  });

  it("offers thumbnails only for raster images, PDFs, videos, office packages and books", () => {
    for (const extension of thumbnailExtensions()) {
      const kind = FileKind.of(`a.${extension}`);
      expect(kind.type === "unplayable" ? kind.media : kind.type).toBeOneOf([
        "image",
        "video",
        "pdf",
        "office",
        "book",
      ]);
    }
    expect(hasThumbnail("Novel.epub")).toBe(true);
    expect(hasThumbnail("Novel.mobi")).toBe(true);
    expect(hasThumbnail("Novel.AZW3")).toBe(true);
    // Only ZIP packages keep a picture the server reads.
    expect(hasThumbnail("Budget.docx")).toBe(true);
    expect(hasThumbnail("Budget.doc")).toBe(false);
    expect(hasThumbnail("Notes.rtf")).toBe(false);
    expect(hasThumbnail("Photo.JPG")).toBe(true);
    expect(hasThumbnail("a.pdf")).toBe(true);
    expect(hasThumbnail("a.svg")).toBe(false);
    expect(hasThumbnail("a.mp3")).toBe(false);
    expect(hasThumbnail(".png")).toBe(false);
    // FLV is video; a Flash movie is mostly vector animation, with no frame FFmpeg decodes.
    expect(hasThumbnail("Intro.flv")).toBe(true);
    expect(hasThumbnail("Intro.swf")).toBe(false);
  });
});
