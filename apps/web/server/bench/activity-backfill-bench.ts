/**
 * Reading earlier file history from the audit log on a large installation: a database file
 * with 100,000 files on disk and their identities, links, grants, versions and Trash, and an
 * audit log of over 20,000 events about them. Prints one JSON line: how long the run took,
 * its batches, the longest the event loop was blocked, and what was written and left out; then
 * how long a later start's check takes. Run it capped, for example:
 *
 *   systemd-run --user --scope -q -p MemoryMax=8G -p CPUQuota=600% \
 *     bun apps/web/server/bench/activity-backfill-bench.ts
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ActivityBackfill } from "../activity-backfill";
import { openDatabase } from "../db/connection";
import { migrateDatabase } from "../db/migrate-database";

const folders = 1_000;
const perFolder = 100;
const workspace = await mkdtemp("/var/tmp/nimbus-backfill-bench-");
try {
  const dataRoot = path.join(workspace, "data");
  const filePath = (index: number) =>
    `folder-${Math.floor(index / perFolder)}/file-${index % perFolder}.txt`;
  const items = folders * perFolder;
  for (let folder = 0; folder < folders; folder++)
    await mkdir(path.join(dataRoot, `folder-${folder}`), { recursive: true });
  for (let start = 0; start < items; start += 2_000)
    await Promise.all(
      Array.from({ length: Math.min(2_000, items - start) }, (_, offset) =>
        writeFile(path.join(dataRoot, filePath(start + offset)), "x"),
      ),
    );

  const { sqlite } = openDatabase(path.join(workspace, "db.sqlite"));
  migrateDatabase(sqlite);
  const base = Date.now() - 100 * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  sqlite.transaction(() => {
    for (let user = 0; user < 20; user++)
      sqlite.run(
        "INSERT INTO user (id, name, email, role) VALUES (?, ?, ?, 'user')",
        [`user-${user}`, `Person ${user}`, `person-${user}@example.test`],
      );
    sqlite.run(
      "INSERT INTO nimbus_group (id, name) VALUES ('group-0', 'Team')",
    );
    // Every item has an identity; a fifth were uploaded since history began.
    const identity = sqlite.query(
      "INSERT INTO nimbus_file_identity (id, path) VALUES (?, ?)",
    );
    const activity = sqlite.query(
      "INSERT INTO nimbus_file_activity (file_id, at, action, actor_id, actor_label, details) VALUES (?, ?, ?, 'user-0', 'Person 0', ?)",
    );
    for (let index = 0; index < items; index++) {
      identity.run(index + 1, filePath(index));
      if (index % 5 === 4)
        activity.run(index + 1, cutoff + index, "uploaded", null);
      else if (index % 50 === 1)
        activity.run(
          index + 1,
          cutoff + index,
          "renamed",
          JSON.stringify({ from: `old-${index}.txt` }),
        );
    }
    let id = 0;
    let at = base;
    const audit = sqlite.query(
      "INSERT INTO nimbus_audit_event (id, at, action, actor_type, actor_id, actor_label, target_type, target_id, target_label, details) VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?)",
    );
    const event = (
      action: string,
      target: { type: string; id: string; label?: string },
      details: Record<string, unknown> | null = null,
    ) => {
      id++;
      at += 300;
      const actor = `user-${id % 20}`;
      audit.run(
        id,
        at,
        action,
        actor,
        `person-${id % 20}@example.test`,
        target.type,
        target.id,
        target.label ?? null,
        details && JSON.stringify(details),
      );
    };
    const shareRow = sqlite.query(
      "INSERT INTO nimbus_share (id, token, created_by, created_at, mode) VALUES (?, ?, 'user-1', ?, ?)",
    );
    const shareTarget = sqlite.query(
      "INSERT INTO nimbus_share_target (share_id, path) VALUES (?, ?)",
    );
    const share = {
      run(id: string, token: string, path: string, at: number, mode: string) {
        shareRow.run(id, token, at, mode);
        shareTarget.run(id, path);
      },
    };
    const grant = sqlite.query(
      "INSERT INTO nimbus_grant (id, subject_type, subject_id, path, permission) VALUES (?, 'user', ?, ?, 'read')",
    );
    const version = sqlite.query(
      "INSERT INTO nimbus_file_version (id, path, name, size, modified_at, archived_at) VALUES (?, ?, 'v', 1, 1, 1)",
    );
    for (let index = 0; index < 6_000; index++) {
      const at = filePath(index * 13);
      event("share.created", { type: "share", id: `s${index}`, label: at });
      if (index % 3 === 0)
        event(
          "share.updated",
          { type: "share", id: `s${index}`, label: at },
          { mode: "view" },
        );
      if (index % 4 === 0)
        event("share.revoked", { type: "share", id: `s${index}`, label: at });
      else
        share.run(
          `s${index}`,
          `t${index}`,
          at,
          base,
          index % 3 === 0 ? "view" : "download",
        );
    }
    for (let index = 0; index < 6_000; index++) {
      const at = filePath(index * 7 + 3);
      const who = `user-${index % 20}`;
      event(
        "grant.added",
        { type: "path", id: at },
        { subjectType: "user", subjectId: who, permission: "read" },
      );
      if (index % 5 === 0)
        event(
          "grant.removed",
          { type: "path", id: at },
          { subjectType: "user", subjectId: who, permission: "read" },
        );
      else grant.run(`g${index}`, who, at);
    }
    for (let index = 0; index < 1_500; index++) {
      const at = filePath(index * 11 + 5);
      event(
        "trash.moved",
        { type: "path", id: at },
        { trashId: `trash-${index}` },
      );
      event(
        "trash.restored",
        { type: "path", id: at },
        { trashId: `trash-${index}` },
      );
    }
    for (let index = 0; index < 1_500; index++) {
      const at = filePath(index * 17 + 2);
      event(
        "version.restored",
        { type: "path", id: at },
        { versionId: `v${index}` },
      );
      version.run(`v${index}`, at);
    }
    for (let index = 0; index < 5_000; index++)
      event("auth.sign_in", { type: "user", id: `user-${index % 20}` });
  })();
  const auditEvents = sqlite
    .query("SELECT count(*) AS n FROM nimbus_audit_event")
    .get();

  let longest = 0;
  let last = performance.now();
  const monitor = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last - 5);
    last = now;
  }, 5);
  let batches = 0;
  const outcome = await ActivityBackfill.run(sqlite, {
    dataRoot,
    shouldStop: () => {
      batches++;
      return false;
    },
  });
  clearInterval(monitor);
  const again = performance.now();
  const second = await ActivityBackfill.run(sqlite, { dataRoot });
  const laterStartMs = performance.now() - again;
  console.log(
    JSON.stringify({
      items,
      auditEvents,
      outcome,
      batches,
      longestStallMs: Math.round(longest),
      laterStart: { outcome: second.kind, ms: Number(laterStartMs.toFixed(2)) },
    }),
  );
  sqlite.close();
} finally {
  await rm(workspace, { recursive: true, force: true });
}
