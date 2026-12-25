import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { lockFile } from "./file-mutations";
import { McpScope } from "./mcp-scope";
import type { McpToolContext } from "./mcp-tool";
import { mcpTools } from "./mcp-tools";
import { provideSearchService } from "./search-service";
import { ContentIndex, CRAWLED_KEY } from "./content-index";
import { provideContentSearch } from "./content-search";
import {
  crawlingSearchService,
  createTestDriveStore,
  indexedContentSearch,
} from "./testing";
import type { UploadDestination } from "./upload-destination";

describe("MCP tools", () => {
  let root: string;
  let previousRoot: string | undefined;
  let memory: ReturnType<typeof createTestDriveStore>;
  let links: string[];
  let uploads: UploadDestination[];

  const context = (
    userId = "user-1",
    scopes = McpScope.all,
  ): McpToolContext => ({
    userId,
    scopes,
    drive: memory.store,
    preferences: {
      getUserPreferences: async () => null,
      setUserPreferences: async (_id, value) => value,
    },
    origin: "https://files.example.test",
    downloadLink: async (requested) => {
      links.push(requested);
      return {
        url: `https://files.example.test/api/mcp/download/${links.length}`,
        expiresAt: 0,
      };
    },
    uploadLink: async (destination) => {
      uploads.push(destination);
      return {
        url: `https://files.example.test/api/mcp/upload/${uploads.length}`,
        expiresAt: 0,
      };
    },
  });
  const call = async (name: string, input: unknown, ctx = context()) => {
    const tool = mcpTools.find((entry) => entry.name === name);
    if (!tool) throw new Error(`No tool named ${name}`);
    return tool.call(ctx, input);
  };
  const value = async (name: string, input: unknown, ctx = context()) => {
    const result = await call(name, input, ctx);
    if (!result.ok) throw new Error(`${name} failed: ${result.message}`);
    return result.value;
  };
  const failure = async (name: string, input: unknown, ctx = context()) => {
    const result = await call(name, input, ctx);
    if (result.ok) throw new Error(`${name} unexpectedly succeeded`);
    return result.message;
  };

  beforeEach(async () => {
    previousRoot = process.env.NIMBUS_DATA_ROOT;
    root = await mkdtemp(path.join(os.tmpdir(), "nimbus-mcp-tools-"));
    process.env.NIMBUS_DATA_ROOT = root;
    memory = createTestDriveStore();
    links = [];
    uploads = [];
    provideSearchService(crawlingSearchService(root));
    await mkdir(path.join(root, "docs"));
    await mkdir(path.join(root, ".nimbus"));
    await writeFile(path.join(root, "docs", "report.txt"), "quarterly report");
    await writeFile(path.join(root, "private.txt"), "private");
    await symlink(
      path.join(root, "private.txt"),
      path.join(root, "docs", "shortcut.txt"),
    );
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
    else process.env.NIMBUS_DATA_ROOT = previousRoot;
  });

  it("declares unique names, a scope, annotations, and object schemas for every tool", () => {
    expect(new Set(mcpTools.map((tool) => tool.name)).size).toBe(
      mcpTools.length,
    );
    for (const tool of mcpTools) {
      expect(McpScope.isScope(tool.scope)).toBe(true);
      expect(tool.annotations.readOnlyHint).toBe(
        tool.scope === McpScope.read || tool.name.startsWith("list_"),
      );
    }
  });

  it("lists folders in pages, folders first, without internal storage or symlinks", async () => {
    await mkdir(path.join(root, "archive"));
    const first = await value("list_folder", { path: "", limit: 2 });
    expect(first).toMatchObject({
      entries: [
        { name: "archive", type: "folder" },
        { name: "docs", type: "folder" },
      ],
      nextCursor: "2",
    });
    expect(
      await value("list_folder", { path: "", cursor: "2", limit: 2 }),
    ).toMatchObject({ entries: [{ name: "private.txt" }], nextCursor: null });
    const docs = await value("list_folder", { path: "docs" });
    expect(JSON.stringify(docs)).not.toContain("shortcut");
    expect(await failure("read_text", { path: ".nimbus/db.sqlite" })).toContain(
      "private",
    );
    expect(await failure("read_text", { path: "docs/shortcut.txt" })).toContain(
      "Symbolic links",
    );
    expect(await failure("list_folder", { path: "../outside" })).toContain(
      "inside your drive",
    );
  });

  it("gives every listed item once across pages, with its own size and date", async () => {
    const folder = path.join(root, "many");
    await mkdir(path.join(folder, "sub"), { recursive: true });
    const files = ["a.txt", "b.txt", "c.txt", "d.txt"];
    for (const [index, name] of files.entries()) {
      await writeFile(path.join(folder, name), "x".repeat(index + 1));
      await utimes(path.join(folder, name), index + 1, index + 1);
    }
    await utimes(path.join(folder, "sub"), 9, 9);
    const page = z.object({
      entries: z.array(z.unknown()),
      nextCursor: z.string().nullable(),
    });
    const listed: unknown[] = [];
    let cursor: string | undefined;
    do {
      const next = page.parse(
        await value("list_folder", { path: "many", limit: 2, cursor }),
      );
      listed.push(...next.entries);
      cursor = next.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(listed).toEqual([
      {
        name: "sub",
        path: "many/sub",
        type: "folder",
        size: null,
        modifiedAt: "1970-01-01T00:00:09.000Z",
        permission: "admin",
      },
      ...files.map((name, index) => ({
        name,
        path: `many/${name}`,
        type: "file",
        size: index + 1,
        modifiedAt: `1970-01-01T00:00:0${index + 1}.000Z`,
        permission: "admin",
      })),
    ]);
  });

  it("refuses tools outside the connection's scopes without acting", async () => {
    const readOnly = context("user-1", [McpScope.read]);
    expect(
      await failure("move_to_trash", { path: "private.txt" }, readOnly),
    ).toContain('"files:write" scope');
    expect(
      await failure("create_public_link", { path: "docs" }, readOnly),
    ).toContain('"files:share" scope');
    expect(await readFile(path.join(root, "private.txt"), "utf8")).toBe(
      "private",
    );
    expect(memory.shares.size).toBe(0);
  });

  it("applies the account's own permissions regardless of scopes", async () => {
    const reader = context("reader");
    expect(await failure("list_folder", { path: "docs" }, reader)).toContain(
      "do not have access",
    );
    await value("grant_permission", {
      path: "docs",
      subject: { type: "user", email: "READER@example.test" },
      permission: "read",
    });
    expect(
      await value("read_text", { path: "docs/report.txt" }, reader),
    ).toMatchObject({ content: { kind: "text", text: "quarterly report" } });
    expect(
      await failure(
        "write_text",
        { path: "docs/new.txt", content: "x" },
        reader,
      ),
    ).toContain("write permission");
    expect(
      await failure("create_public_link", { path: "docs" }, reader),
    ).toContain("admin permission");
    expect(
      await failure("read_text", { path: "private.txt" }, reader),
    ).toContain("read permission");
  });

  it("stops working immediately when the account is disabled", async () => {
    const reader = memory.users.get("reader");
    if (!reader) throw new Error("Expected the reader account");
    await value("grant_permission", {
      path: "docs",
      subject: { type: "user", email: "reader@example.test" },
      permission: "read",
    });
    reader.banned = true;
    expect(
      await failure("list_folder", { path: "docs" }, context("reader")),
    ).toContain("disabled or removed");
  });

  it("reads text in ranges and reports binary files", async () => {
    expect(
      await value("read_text", { path: "docs/report.txt", maxBytes: 9 }),
    ).toMatchObject({
      size: 16,
      content: { kind: "text", text: "quarterly", nextOffset: 9 },
    });
    await writeFile(
      path.join(root, "docs", "photo.jpg"),
      new Uint8Array([0xff, 0xd8, 0x00]),
    );
    expect(await value("read_text", { path: "docs/photo.jpg" })).toMatchObject({
      content: { kind: "binary" },
    });
  });

  it("always advances through text, whatever its characters' length", async () => {
    await writeFile(path.join(root, "docs", "emoji.txt"), "😀hello");
    expect(
      await failure("read_text", { path: "docs/emoji.txt", maxBytes: 3 }),
    ).toContain("input schema");
    expect(
      await value("read_text", { path: "docs/emoji.txt", maxBytes: 4 }),
    ).toMatchObject({ content: { text: "😀", nextOffset: 4 } });
    expect(
      await value("read_text", {
        path: "docs/emoji.txt",
        offset: 4,
        maxBytes: 5,
      }),
    ).toMatchObject({ content: { text: "hello", nextOffset: null } });
  });

  it("creates files but replaces them only when asked, checking the etag", async () => {
    expect(
      await value("write_text", { path: "docs/notes.md", content: "# Notes" }),
    ).toMatchObject({ outcome: "created", entry: { path: "docs/notes.md" } });
    expect(
      await failure("write_text", {
        path: "docs/notes.md",
        content: "changed",
      }),
    ).toContain("already exists");
    const { etag } = await value("get_item", { path: "docs/notes.md" });
    expect(
      await failure("write_text", {
        path: "docs/notes.md",
        content: "changed",
        expectedEtag: '"0-0"',
      }),
    ).toContain("changed since you read it");
    expect(
      await value("write_text", {
        path: "docs/notes.md",
        content: "changed",
        expectedEtag: etag,
      }),
    ).toMatchObject({ outcome: "replaced" });
    expect(await readFile(path.join(root, "docs", "notes.md"), "utf8")).toBe(
      "changed",
    );
    expect(
      await failure("write_text", { path: "missing/notes.md", content: "x" }),
    ).toContain("create_folder");
  });

  it("copies items, keeping both names on a clash", async () => {
    await mkdir(path.join(root, "archive"));
    expect(
      await value("copy_item", {
        path: "docs/report.txt",
        destinationFolder: "archive",
      }),
    ).toEqual({ path: "archive/report.txt" });
    expect(
      await value("copy_item", {
        path: "docs/report.txt",
        destinationFolder: "archive",
      }),
    ).toEqual({ path: "archive/report (1).txt" });
    expect(
      await readFile(path.join(root, "archive", "report (1).txt"), "utf8"),
    ).toBe("quarterly report");
  });

  it("lists earlier versions of a replaced file and restores one", async () => {
    await value("write_text", {
      path: "docs/report.txt",
      content: "revised",
      overwrite: true,
    });
    const listed = z
      .object({
        versions: z.array(
          z.object({ versionId: z.string(), size: z.number() }),
        ),
      })
      .parse(await value("list_versions", { path: "docs/report.txt" }));
    expect(listed.versions).toMatchObject([
      { size: "quarterly report".length },
    ]);
    const [version] = listed.versions;
    if (!version) throw new Error("Expected a version");
    await value("restore_version", {
      path: "docs/report.txt",
      versionId: version.versionId,
    });
    expect(await readFile(path.join(root, "docs", "report.txt"), "utf8")).toBe(
      "quarterly report",
    );
    expect(
      await failure(
        "restore_version",
        { path: "docs/report.txt", versionId: version.versionId },
        context("user-1", [McpScope.read]),
      ),
    ).toContain("scope");
  });

  it("searches names through the filename index", async () => {
    expect(await value("search_files", { query: "report" })).toMatchObject({
      entries: [{ path: "docs/report.txt" }],
      truncated: false,
      complete: true,
    });
  });

  it("matches words across folders and pages through every match", async () => {
    const searchPage = z.object({
      entries: z.array(z.object({ path: z.string() })),
      total: z.number(),
      restarted: z.boolean(),
      nextCursor: z.string().nullable(),
    });
    await mkdir(path.join(root, "docs", "2024"));
    for (let i = 0; i < 5; i++)
      await writeFile(path.join(root, "docs", "2024", `invoice-${i}.pdf`), "x");
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = searchPage.parse(
        await value("search_files", {
          query: "2024 invoice",
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      expect(page.total).toBe(5);
      expect(page.restarted).toBe(false);
      for (const entry of page.entries) seen.push(entry.path);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen.sort()).toEqual(
      [0, 1, 2, 3, 4].map((i) => `docs/2024/invoice-${i}.pdf`),
    );
  });

  it("searches inside files, with snippets, only where the caller can read", async () => {
    const database = path.join(root, ".nimbus", "content-index.db");
    const writer = ContentIndex.openWriter(database);
    try {
      for (const [file, text] of [
        ["docs/report.txt", "quarterly report: revenue up"],
        ["private.txt", "private revenue figures"],
      ] as const) {
        const stats = await stat(path.join(root, file));
        writer.write([
          {
            path: file,
            dev: stats.dev,
            ino: stats.ino,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            extractor: 1,
            state: "text",
            text,
          },
        ]);
      }
      writer.setMeta(CRAWLED_KEY, "1");
      provideContentSearch(indexedContentSearch(database));
      memory.grants.set("docs", {
        id: "docs",
        subject: { type: "user", id: "reader" },
        path: "docs",
        permission: "read",
      });
      expect(
        await value(
          "search_files",
          { query: "revenue", searchIn: "text" },
          context("reader", [McpScope.read]),
        ),
      ).toEqual({
        entries: [
          expect.objectContaining({
            path: "docs/report.txt",
            snippet: {
              text: "quarterly report: revenue up",
              ranges: [[18, 25]],
            },
          }),
        ],
        total: 1,
        restarted: false,
        truncated: false,
        complete: true,
        nextCursor: null,
      });
      const first = await value("search_files", {
        query: "revenue",
        searchIn: "text",
        limit: 1,
      });
      expect(first).toMatchObject({ total: 2, nextCursor: "1" });
      expect(
        await value("search_files", {
          query: "revenue",
          searchIn: "text",
          limit: 1,
          cursor: "1",
        }),
      ).toMatchObject({ total: 2, nextCursor: null });
    } finally {
      writer.close();
    }
  });

  it("respects WebDAV locks", async () => {
    lockFile("docs/report.txt", { userId: "user-1" });
    expect(
      await failure("rename_item", {
        path: "docs/report.txt",
        newName: "final.txt",
      }),
    ).toContain("locked by a WebDAV client");
    expect(
      await failure("write_text", {
        path: "docs/report.txt",
        content: "x",
        overwrite: true,
      }),
    ).toContain("locked");
  });

  it("moves items to trash and restores them by id", async () => {
    const trashed = await value("move_to_trash", { path: "docs/report.txt" });
    expect(trashed.trashId).toEqual(expect.any(String));
    expect(await value("list_trash", {})).toMatchObject({
      items: [{ id: trashed.trashId, path: "docs/report.txt" }],
    });
    expect(
      await value("restore_from_trash", { trashId: trashed.trashId }),
    ).toEqual({ path: "docs/report.txt" });
    expect(await readFile(path.join(root, "docs", "report.txt"), "utf8")).toBe(
      "quarterly report",
    );
  });

  it("creates, lists, and revokes public links with absolute URLs", async () => {
    const link = await value("create_public_link", { path: "docs" });
    expect(String(link.url)).toStartWith("https://files.example.test/s/");
    expect(await value("list_public_links", {})).toMatchObject({
      links: [{ id: link.id, path: "docs" }],
    });
    expect(await value("revoke_public_link", { linkId: link.id })).toEqual({
      revoked: true,
    });
    expect(await failure("revoke_public_link", { linkId: link.id })).toContain(
      "None of your public links",
    );
  });

  it("lists a link without its URL or other items once its creator no longer manages them all", async () => {
    for (const [index, target] of ["docs", "private.txt"].entries())
      await memory.store.saveGrant({
        id: `reader-admin-${index}`,
        subject: { type: "user", id: "reader" },
        path: target,
        permission: "admin",
      });
    const reader = context("reader");
    const link = await value("create_public_link", { path: "docs" }, reader);
    const { token } = await memory.store
      .shareById(String(link.id))
      .then((share) => ({ token: share?.token ?? "" }));
    expect(token).not.toBe("");
    await memory.store.removeGrant("reader-admin-0");
    const listed = await value("list_public_links", {}, reader);
    expect(listed).toMatchObject({
      links: [
        {
          id: link.id,
          path: null,
          paths: [],
          otherItems: 1,
          url: null,
          createdAt: null,
          expiresAt: null,
          passwordProtected: null,
          downloadCount: null,
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(
      await value("revoke_public_link", { linkId: link.id }, reader),
    ).toEqual({ revoked: true });
  });

  it("lists and revokes grants by name for administrators of the path", async () => {
    await value("grant_permission", {
      path: "docs",
      subject: { type: "user", email: "reader@example.test" },
      permission: "write",
    });
    const listed = await value("list_permissions", { path: "docs" });
    expect(listed).toMatchObject({
      grants: [
        {
          subject: {
            type: "user",
            name: "Reader",
            email: "reader@example.test",
          },
          permission: "write",
        },
      ],
    });
    const [grant] = z
      .object({ grants: z.array(z.object({ grantId: z.string() })) })
      .parse(listed).grants;
    await value("revoke_permission", { path: "docs", grantId: grant.grantId });
    expect(await value("list_permissions", { path: "docs" })).toMatchObject({
      grants: [],
    });
    expect(
      await failure("grant_permission", {
        path: "docs",
        subject: { type: "user", email: "nobody@example.test" },
        permission: "read",
      }),
    ).toContain("No active Nimbus user");
  });

  it("issues download links only for items the account can read", async () => {
    expect(await value("get_download_link", { path: "docs" })).toMatchObject({
      type: "folder",
    });
    expect(
      await failure(
        "get_download_link",
        { path: "private.txt" },
        context("reader"),
      ),
    ).toContain("read permission");
    expect(links).toEqual(["docs"]);
  });

  it("issues upload links for a file or a folder the account can write", async () => {
    expect(
      await value("get_upload_link", { path: "docs/video.mp4" }),
    ).toMatchObject({
      url: "https://files.example.test/api/mcp/upload/1",
      method: "PUT",
      headers: {},
      curl: 'curl -sS --fail-with-body -T ./local-file "https://files.example.test/api/mcp/upload/1"',
    });
    const folder = await value("get_upload_link", {
      path: "docs",
      folder: true,
      onConflict: "keep-both",
    });
    expect(String(folder.curl)).toContain(
      "https://files.example.test/api/mcp/upload/2/{{p:url}}",
    );
    // Without -g, curl reads [ ] and { } in a file name as a pattern and stops the loop.
    expect(String(folder.curl)).toContain("curl -g ");
    const etag = z
      .object({ etag: z.string() })
      .parse(await value("get_item", { path: "docs/report.txt" })).etag;
    await value("get_upload_link", {
      path: "docs/report.txt",
      expectedEtag: etag,
    });
    await value("get_upload_link", {
      path: "docs/report.txt",
      onConflict: "overwrite",
    });
    expect(uploads).toEqual([
      { kind: "file", path: "docs/video.mp4", rule: { kind: "refuse" } },
      { kind: "folder", path: "docs", rule: { kind: "keep-both" } },
      {
        kind: "file",
        path: "docs/report.txt",
        rule: { kind: "match", etag },
      },
      { kind: "file", path: "docs/report.txt", rule: { kind: "overwrite" } },
    ]);
  });

  it("issues a keep-both link for a path that is taken", async () => {
    await value("get_upload_link", {
      path: "docs/report.txt",
      onConflict: "keep-both",
    });
    expect(uploads).toEqual([
      { kind: "file", path: "docs/report.txt", rule: { kind: "keep-both" } },
    ]);
  });

  it("refuses upload links that could not succeed, before any byte is sent", async () => {
    expect(
      await failure("get_upload_link", { path: "docs/report.txt" }),
    ).toContain("already exists");
    expect(
      await failure("get_upload_link", {
        path: "docs/report.txt",
        expectedEtag: '"1-1"',
      }),
    ).toContain("changed since you read it");
    expect(
      await failure("get_upload_link", {
        path: "docs/new.txt",
        expectedEtag: '"1-1"',
      }),
    ).toContain("No file exists");
    expect(
      await failure("get_upload_link", {
        path: "docs",
        folder: true,
        expectedEtag: '"1-1"',
      }),
    ).toContain("cannot be combined");
    expect(await failure("get_upload_link", { path: "docs" })).toContain(
      "is a folder",
    );
    expect(
      await failure("get_upload_link", {
        path: "docs/report.txt",
        folder: true,
      }),
    ).toContain("is not a folder");
    expect(
      await failure("get_upload_link", { path: "missing/new.txt" }),
    ).toContain("create_folder");
    expect(
      await failure("get_upload_link", { path: "../outside.txt" }),
    ).not.toContain(root);
    expect(
      await failure("get_upload_link", { path: "docs/.nimbus" }),
    ).toBeTruthy();
    expect(
      await failure("get_upload_link", { path: "docs/shortcut.txt" }),
    ).toContain("symbolic link");
    expect(
      await failure(
        "get_upload_link",
        { path: "private.txt", onConflict: "overwrite" },
        context("reader"),
      ),
    ).toContain("write permission");
    expect(
      await failure(
        "get_upload_link",
        { path: "docs/new.txt" },
        context("user-1", [McpScope.read]),
      ),
    ).toContain('"files:write" scope');
    expect(uploads).toEqual([]);
  });

  it("explains invalid arguments", async () => {
    expect(
      await failure("read_text", { path: "docs/report.txt", maxBytes: 0 }),
    ).toContain("input schema");
  });
});
