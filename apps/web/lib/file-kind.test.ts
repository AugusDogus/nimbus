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
    expect(FileKind.of("archive.tar.gz").type).toBe("other");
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

  it("treats dotfiles without an extension as unknown unless named", () => {
    expect(FileKind.of(".bashrc").type).toBe("other");
    expect(FileKind.of(".gitignore").type).toBe("text");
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
    expect(FileKind.of(".png").type).toBe("other");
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
      "script.applescript": { type: "text" },
    };
    for (const [name, kind] of Object.entries(cases))
      expect(FileKind.of(name)).toEqual(kind);
  });

  it("serves every text-like kind as plain text, never as markup", () => {
    for (const name of [
      "page.html",
      "image.svg.txt",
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
  });

  it("offers thumbnails only for raster images, PDFs and videos", () => {
    for (const extension of thumbnailExtensions())
      expect(["image", "video", "pdf"]).toContain(
        FileKind.of(`a.${extension}`).type,
      );
    expect(hasThumbnail("Photo.JPG")).toBe(true);
    expect(hasThumbnail("a.pdf")).toBe(true);
    expect(hasThumbnail("a.svg")).toBe(false);
    expect(hasThumbnail("a.mp3")).toBe(false);
    expect(hasThumbnail(".png")).toBe(false);
  });
});
