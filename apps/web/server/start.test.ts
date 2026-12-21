import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openDatabase } from "./db/connection";
import { migrateDatabase } from "./db/migrate-database";
import { InstallationLock } from "./installation-lock";
import { ServerChild } from "./server-child-testing";

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), "nimbus-start-"));
  await mkdir(path.join(workspace, "data"));
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** The environment of a server that would start. */
const valid = () => ({
  PATH: process.env.PATH ?? "",
  NODE_ENV: "production",
  NIMBUS_DATA_ROOT: path.join(workspace, "data"),
  NIMBUS_CONFIG_ROOT: path.join(workspace, "config"),
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://nimbus.example.test",
  // Unused: startup must stop before listening.
  PORT: "0",
});

/** Start the server with `env`; it must exit on its own. */
const start = (env: Record<string, string>) =>
  ServerChild.exit({ cwd: workspace, env: { ...valid(), ...env } });

/** Exited by itself with a failure code, its output containing `message`. */
const refused = (message: string) => {
  const exit: unknown = expect.stringMatching(/^exited with code [1-9]/);
  const output: unknown = expect.stringContaining(message);
  return { exit, output };
};

test("an invalid NIMBUS_MCP_ENABLED stops startup with a message naming it", async () => {
  expect<unknown>(await start({ NIMBUS_MCP_ENABLED: "no" })).toEqual(
    refused('NIMBUS_MCP_ENABLED is "no"'),
  );
});

test("an invalid NIMBUS_HOMES_PATH stops startup with a message naming it", async () => {
  expect<unknown>(await start({ NIMBUS_HOMES_PATH: "../outside" })).toEqual(
    refused("NIMBUS_HOMES_PATH must be"),
  );
});

test("a missing data root stops startup with a message naming it", async () => {
  const missing = path.join(workspace, "missing");
  const result = await start({ NIMBUS_DATA_ROOT: missing });
  expect<unknown>(result).toEqual(refused(`NIMBUS_DATA_ROOT is ${missing}`));
  expect(result.output).not.toContain("no such file or directory");
});

test("PORT=0 without BETTER_AUTH_URL stops startup with a message naming both", async () => {
  const { BETTER_AUTH_URL: _unset, ...env } = valid();
  expect<unknown>(await ServerChild.exit({ cwd: workspace, env })).toEqual(
    refused("PORT is 0, so Nimbus would listen on a port it cannot know"),
  );
});

test("a signed-out page request to the server's internal http address is redirected with a relative Location", async () => {
  // As behind a proxy that terminates TLS: the request reaches Nimbus as plain http on its own
  // host and port, which must not leak into the address the browser is sent to.
  await ServerChild.run(
    {
      cwd: workspace,
      env: {
        ...valid(),
        BETTER_AUTH_URL: "https://files.example.test",
        // Development pages come from Vite, which a redirect never asks for.
        NODE_ENV: "development",
        NIMBUS_VITE_ORIGIN: "http://127.0.0.1:9",
      },
    },
    async (server) => {
      const response = await fetch(`${server.url}/start`, {
        headers: { "Sec-Fetch-Dest": "document" },
        redirect: "manual",
      });
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login");
    },
  );
});

test("a second server on one installation stops with a message naming it", async () => {
  // Two servers on one database and data root would each recover the other's changes in
  // progress as a crash's leftovers.
  await mkdir(path.join(workspace, "config"));
  const held = InstallationLock.acquire(path.join(workspace, "config"));
  if (!held.ok) throw new Error(held.error.message);
  try {
    expect<unknown>(await start({})).toEqual(
      refused("Another Nimbus server is using this installation"),
    );
  } finally {
    held.value.release();
  }
});

test("a server reads an older file's sharing from the audit log into its history once it is ready", async () => {
  await mkdir(path.join(workspace, "config"));
  await writeFile(path.join(workspace, "data", "report.pdf"), "pdf");
  const databaseFile = path.join(workspace, "config", "db.sqlite");
  // As a server from before file activity left it: a link and its audit event, no history.
  const older = openDatabase(databaseFile);
  migrateDatabase(older.sqlite);
  older.sqlite.run(
    "INSERT INTO user (id, name, email, role) VALUES ('owner', 'Owner', 'owner@example.test', 'admin')",
  );
  older.sqlite.run(
    "INSERT INTO nimbus_share (id, token, created_by, created_at, mode) VALUES ('s1', 't1', 'owner', 1, 'view')",
  );
  older.sqlite.run(
    "INSERT INTO nimbus_share_target (share_id, path) VALUES ('s1', 'report.pdf')",
  );
  older.sqlite.run(
    "INSERT INTO nimbus_audit_event (at, action, actor_type, actor_id, actor_label, target_type, target_id, target_label) VALUES (?, 'share.created', 'user', 'owner', 'owner@example.test', 'share', 's1', 'report.pdf')",
    // Recent enough that the retention cleanup at startup keeps it.
    [Date.now() - 60_000],
  );
  older.sqlite.close();
  await ServerChild.run(
    {
      cwd: workspace,
      env: {
        ...valid(),
        NODE_ENV: "development",
        NIMBUS_VITE_ORIGIN: "http://127.0.0.1:9",
      },
    },
    async (server) => {
      for (
        let tries = 0;
        !server.output().includes("earlier file history");
        tries++
      ) {
        if (tries > 200) throw new Error("The backfill never reported.");
        await Bun.sleep(50);
      }
      expect(server.output()).toContain(
        "Nimbus read 1 earlier file history events",
      );
      const database = new Database(databaseFile, { readonly: true });
      try {
        expect(
          database
            .query(
              "SELECT i.path, a.action, a.details FROM nimbus_file_activity a JOIN nimbus_file_identity i ON i.id = a.file_id",
            )
            .all(),
        ).toEqual([
          {
            path: "report.pdf",
            action: "link_created",
            details: '{"mode":"view"}',
          },
        ]);
      } finally {
        database.close();
      }
    },
  );
});
