import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAccess } from "@nimbus/api/access";
import type { Share, ShareMode } from "@nimbus/api/drive-store";
import { createTestDriveStore, linkTargets } from "@nimbus/api/testing";
import { EditLimits } from "@/lib/edit-limits";
import { FileInspection } from "@/lib/file-inspection";
import { InspectRoute } from "./inspect-route";
import { SqliteContents } from "./sqlite-contents";

const bsdtar =
  Bun.which("bsdtar") !== null &&
  Bun.which("bsdcat") !== null &&
  Bun.which("prlimit") !== null;

describe("the inspect endpoint", () => {
  let root: string;
  const previousRoot = process.env.NIMBUS_DATA_ROOT;
  beforeEach(async () => {
    process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret";
    root = await mkdtemp(path.join(os.tmpdir(), "nimbus-inspect-route-"));
    process.env.NIMBUS_DATA_ROOT = root;
    await writeFile(
      path.join(root, "tool.exe"),
      new Uint8Array([0x4d, 0x5a, 1, 2, 3]),
    );
    const db = new Database(path.join(root, "Budget.db"));
    db.run("CREATE TABLE items (name TEXT)");
    db.run("INSERT INTO items VALUES ('Paper')");
    db.close();
    if (bsdtar) {
      const source = path.join(root, ".source");
      await mkdir(path.join(source, "Design"), { recursive: true });
      await writeFile(path.join(source, "Design", "notes.txt"), "Budget\n");
      const child = Bun.spawn(
        [
          "bsdtar",
          "-cf",
          path.join(root, "Design.zip"),
          "--format",
          "zip",
          "Design",
        ],
        { cwd: source },
      );
      expect(await child.exited).toBe(0);
      await writeFile(
        path.join(root, "Budget.csv.gz"),
        Bun.gzipSync(Buffer.from("a,b\n")),
      );
      await writeFile(
        path.join(root, "README.gz"),
        Bun.gzipSync(Buffer.from("Read me\n")),
      );
      await writeFile(
        path.join(root, "data.gz"),
        Bun.gzipSync(new Uint8Array([0, 1, 2, 3])),
      );
      await writeFile(
        path.join(root, "log.txt.gz"),
        Bun.gzipSync(Buffer.alloc(EditLimits.open + 10, "x")),
      );
    }
  });
  afterEach(async () => {
    if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
    else process.env.NIMBUS_DATA_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });

  /** A request for `query` on a one-download link to `file`, or as its owner without `mode`. */
  async function inspecting(
    file: string,
    mode: ShareMode | null,
    held: Effect.Effect<boolean> = Effect.succeed(true),
  ) {
    const { store } = createTestDriveStore();
    const created: Share = {
      id: "link",
      token: "token",
      targets: linkTargets(file),
      createdBy: "user-1",
      createdAt: 0,
      expiresAt: null,
      passwordHash: null,
      downloadCount: 0,
      maxDownloads: 1,
      mode: mode ?? "download",
    };
    await store.createShare(created);
    const access = await getAccess(store, "user-1");
    const ask = (query: string, cookie?: string) =>
      InspectRoute.serve(
        new Request(`http://localhost/api/share/token/inspect?path=${query}`, {
          headers: cookie ? { cookie } : {},
        }),
        async () =>
          mode === null
            ? { access, relative: file, share: null }
            : {
                access,
                relative: file,
                share: created,
                held,
              },
        store,
      );
    const count = async () =>
      (await store.getShare("token"))?.downloadCount ?? -1;
    return { ask, count };
  }

  const inspection = async (response: Response) =>
    FileInspection.parse(await response.json());

  /** Inspections carry the sandbox policy file bytes do, whatever they are opened as. */
  const expectSandboxed = (response: Response) => {
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  };

  const cookieOf = (response: Response) =>
    (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  test("a link that stops holding the file once it is open answers nothing and counts no view", async () => {
    const { ask, count } = await inspecting(
      "tool.exe",
      "download",
      Effect.succeed(false),
    );
    const answer = await ask("&bytes=65536");
    expect(answer.status).toBe(404);
    expect(await answer.text()).not.toContain("Windows executable");
    expect(await count()).toBe(0);
  });

  test("answers a file's first bytes, its size and time", async () => {
    const { ask } = await inspecting("tool.exe", null);
    const answer = await ask("&bytes=65536");
    expect(answer.status).toBe(200);
    expectSandboxed(answer);
    const body = await inspection(answer);
    if (body.type !== "bytes" || body.head === null)
      throw new Error("Expected the file's bytes.");
    expect(body.size).toBe(5);
    expect(body.label).toBe("Windows executable");
    expect(Buffer.from(body.head, "base64")).toEqual(
      Buffer.from([0x4d, 0x5a, 1, 2, 3]),
    );
  });

  test("refuses sizes it does not offer and entries of files that are not archives", async () => {
    const { ask } = await inspecting("tool.exe", null);
    const refused = await ask("&bytes=999999999");
    expect(refused.status).toBe(400);
    expectSandboxed(refused);
    expect((await ask("")).status).toBe(415);
  });

  test("counts a link's first inspection as its download, and continues it after", async () => {
    const { ask, count } = await inspecting("tool.exe", "download");
    const first = await ask("&bytes=65536");
    expect(first.status).toBe(200);
    expect(await count()).toBe(1);
    const more = await ask("&bytes=262144", cookieOf(first));
    expect(more.status).toBe(200);
    expect(await count()).toBe(1);
    // Without the proof, the used-up link refuses.
    expect((await ask("&bytes=65536")).status).toBe(404);
  });

  test("names a file on a preview-only link without sending its bytes", async () => {
    const { ask } = await inspecting("tool.exe", "view");
    expect(await inspection(await ask("&bytes=65536"))).toMatchObject({
      type: "bytes",
      label: "Windows executable",
      head: null,
    });
  });

  describe.skipIf(!SqliteContents.available())("a database", () => {
    test("lists its tables and reads one's first rows", async () => {
      const { ask } = await inspecting("Budget.db", null);
      const tables = await ask("");
      expectSandboxed(tables);
      expect(await inspection(tables)).toEqual({
        type: "database",
        listing: {
          type: "tables",
          tables: [{ name: "items", rows: 1, moreRows: false }],
          moreTables: false,
        },
      });
      expect(await inspection(await ask("&table=items"))).toEqual({
        type: "table",
        rows: {
          type: "rows",
          columns: ["name"],
          rows: [["Paper"]],
          moreRows: false,
          moreColumns: false,
        },
      });
      expect((await ask("&entry=items")).status).toBe(415);
    });

    test("reads a link's tables within its counted view, on preview-only links too", async () => {
      const { ask, count } = await inspecting("Budget.db", "view");
      expect((await ask("&table=items")).status).toBe(403);
      const listed = await ask("");
      expect(listed.status).toBe(200);
      expect(await count()).toBe(1);
      const rows = await ask("&table=items", cookieOf(listed));
      expect(await inspection(rows)).toMatchObject({ type: "table" });
      expect(await count()).toBe(1);
    });
  });

  describe.skipIf(!bsdtar)("with bsdtar", () => {
    test("lists an archive and opens a text entry inline", async () => {
      const { ask } = await inspecting("Design.zip", null);
      const answer = await ask("");
      expectSandboxed(answer);
      const listed = await inspection(answer);
      expect(listed).toMatchObject({
        type: "archive",
        downloads: true,
        listing: {
          type: "entries",
          entries: [{ name: "Design" }, { name: "Design/notes.txt" }],
        },
      });
      const entry = await ask("&entry=Design%2Fnotes.txt");
      expect(entry.headers.get("content-type")).toBe(
        "text/plain; charset=utf-8",
      );
      expect(entry.headers.get("content-disposition")).toStartWith("inline");
      expect(entry.headers.get("content-security-policy")).toContain("sandbox");
      expect(await entry.text()).toBe("Budget\n");
      const download = await ask("&entry=Design%2Fnotes.txt&download=1");
      expect(download.headers.get("content-disposition")).toStartWith(
        "attachment",
      );
    });

    test("serves a link's entries only within its counted view", async () => {
      const { ask, count } = await inspecting("Design.zip", "download");
      expect((await ask("&entry=Design%2Fnotes.txt")).status).toBe(403);
      const listed = await ask("");
      expect(listed.status).toBe(200);
      expect(await count()).toBe(1);
      const entry = await ask("&entry=Design%2Fnotes.txt", cookieOf(listed));
      expect(await entry.text()).toBe("Budget\n");
      expect(await count()).toBe(1);
    });

    test("never downloads an entry from a preview-only link", async () => {
      const { ask } = await inspecting("Design.zip", "view");
      const listed = await ask("");
      expect(await inspection(listed.clone())).toMatchObject({
        downloads: false,
      });
      expect(
        (await ask("&entry=Design%2Fnotes.txt&download=1", cookieOf(listed)))
          .status,
      ).toBe(403);
      expect(
        (await ask("&entry=Design%2Fnotes.txt", cookieOf(listed))).status,
      ).toBe(200);
    });

    test("shows the file a compressed file holds by its own name, and downloads it", async () => {
      const { ask } = await inspecting("Budget.csv.gz", null);
      // The name asked for does not matter; the header and the archive's name decide.
      const shown = await ask("&entry=photo.png");
      expect(shown.status).toBe(200);
      expect(shown.headers.get("content-type")).toBe(
        "text/plain; charset=utf-8",
      );
      expect(shown.headers.get("content-disposition")).toContain("Budget.csv");
      expect(await shown.text()).toBe("a,b\n");
      const download = await ask("&entry=Budget.csv&download=1");
      expect(download.headers.get("content-disposition")).toStartWith(
        "attachment",
      );
      expect(await download.text()).toBe("a,b\n");
    });

    test("shows a long text's first part, and says more follows", async () => {
      const { ask } = await inspecting("log.txt.gz", null);
      const shown = await ask("&entry=log.txt");
      expect(shown.status).toBe(206);
      expect(shown.headers.get("content-range")).toBe(
        `bytes 0-${EditLimits.open - 1}/*`,
      );
      expect((await shown.arrayBuffer()).byteLength).toBe(EditLimits.open);
      const download = await ask("&entry=log.txt&download=1");
      expect(download.status).toBe(200);
      expect((await download.arrayBuffer()).byteLength).toBe(
        EditLimits.open + 10,
      );
    });

    test("shows a file whose name says nothing as text only when its bytes are", async () => {
      const text = await (await inspecting("README.gz", null)).ask("&entry=x");
      expect(text.headers.get("content-type")).toBe(
        "text/plain; charset=utf-8",
      );
      expect(await text.text()).toBe("Read me\n");
      const bytes = await (await inspecting("data.gz", null)).ask("&entry=x");
      expect(bytes.status).toBe(415);
      expect(
        (await (await inspecting("data.gz", null)).ask("&entry=x&download=1"))
          .status,
      ).toBe(200);
    });
  });
});
