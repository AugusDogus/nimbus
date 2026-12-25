import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { flushAudit, resetAuditForTest, setAuditSink } from "@nimbus/api/audit";
import { runDrive } from "@nimbus/api/drive-runtime";
import { downloadBackup } from "./backup-download";

const name = "nimbus-20260101T000000Z.sqlite";
let directory: string;
let recorded: string[];
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "nimbus-backup-download-"));
  await writeFile(path.join(directory, name), "bytes");
  recorded = [];
  resetAuditForTest();
  setAuditSink(
    async (events) => void recorded.push(...events.map(({ action }) => action)),
  );
});
afterEach(async () => {
  resetAuditForTest();
  await rm(directory, { recursive: true, force: true });
});

const send = (method: string) =>
  runDrive(
    downloadBackup(
      new Request(`http://localhost/api/backups/${name}`, { method }),
      { id: "user-1", email: "owner@example.test" },
      directory,
      name,
    ),
  );

test("only a GET of a backup is recorded as a download", async () => {
  const head = await send("HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe("5");
  await head.body?.cancel();
  await flushAudit();
  expect(recorded).toEqual([]);

  const get = await send("GET");
  expect(await get.text()).toBe("bytes");
  await flushAudit();
  expect(recorded).toEqual(["backup.downloaded"]);
});
