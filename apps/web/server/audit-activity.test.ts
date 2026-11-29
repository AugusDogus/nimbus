import { describe, expect, test } from "bun:test";
import {
  AuditActivity,
  type AuditRow,
  type AuditSnapshot,
  type IdentityEventRow,
} from "./audit-activity";

/** Audit rows one minute apart, the way the older server recorded them. */
function trail() {
  const rows: AuditRow[] = [];
  const add = (
    action: string,
    target: { id: string; label?: string },
    details: Record<string, unknown> | null = null,
  ) => {
    const id = rows.length + 1;
    rows.push({
      id,
      at: id * 60_000,
      action,
      actorType: "user",
      actorId: "owner",
      actorLabel: "owner@example.test",
      targetId: target.id,
      targetLabel: target.label ?? null,
      details,
    });
    return id;
  };
  return {
    rows,
    shareCreated: (share: string, at: string) =>
      add(
        "share.created",
        { id: share, label: at },
        { passwordProtected: false },
      ),
    shareUpdated: (share: string, at: string, mode: string) =>
      add(
        "share.updated",
        { id: share, label: at },
        { mode, password: "keep" },
      ),
    shareRevoked: (share: string, at: string) =>
      add("share.revoked", { id: share, label: at }),
    granted: (at: string, who = "alice", permission = "read") =>
      add(
        "grant.added",
        { id: at },
        {
          subjectType: "user",
          subjectId: who,
          permission,
        },
      ),
    ungranted: (at: string, who = "alice", permission = "read") =>
      add(
        "grant.removed",
        { id: at },
        {
          subjectType: "user",
          subjectId: who,
          permission,
        },
      ),
    trashed: (at: string, trashId: string) =>
      add("trash.moved", { id: at }, { trashId }),
    restored: (at: string, trashId: string) =>
      add("trash.restored", { id: at }, { trashId }),
    versionRestored: (at: string, versionId: string) =>
      add("version.restored", { id: at }, { versionId }),
  };
}

const snapshot = (
  rows: AuditRow[],
  rest: Partial<AuditSnapshot> = {},
): AuditSnapshot => ({
  audit: rows,
  cutoff: Number.MAX_SAFE_INTEGER,
  shares: [],
  trash: [],
  versions: [],
  grants: [],
  accounts: new Map([
    ["owner", "Owner"],
    ["alice", "Alice"],
  ]),
  groups: new Set(),
  identityEvents: [],
  ...rest,
});

/** Each planned event as audit id, item path and action. */
const placed = (plan: ReturnType<typeof AuditActivity.plan>) =>
  plan.events.map((event) => [
    event.auditId,
    event.path,
    event.activity.action,
  ]);

describe("matching older audit events to items", () => {
  test("a link's events follow its record to where its file was renamed", () => {
    const log = trail();
    const before = log.granted("a.txt");
    const created = log.shareCreated("s1", "a.txt");
    // Given after the link, the file there may already be another one: a.txt was renamed at
    // some point after the link was made, with nothing recorded.
    log.granted("a.txt", "bob");
    const plan = AuditActivity.plan(
      snapshot(log.rows, {
        shares: [{ id: "s1", path: "b.txt", mode: "download" }],
        grants: [{ subjectType: "user", subjectId: "alice", path: "b.txt" }],
        accounts: new Map([
          ["owner", "Owner"],
          ["alice", "Alice"],
          ["bob", "Bob"],
        ]),
      }),
    );
    expect(placed(plan)).toEqual([
      [before, "b.txt", "access_added"],
      [created, "b.txt", "link_created"],
    ]);
    expect(plan.events[1]?.activity).toEqual({
      action: "link_created",
      mode: "download",
    });
    expect(plan.skipped).toEqual({ "moved-meanwhile": 1 });
  });

  test("a link's path changing between its events moves the files under it", () => {
    const log = trail();
    const inside = log.granted("docs/x.txt");
    log.shareCreated("s1", "docs");
    log.shareUpdated("s1", "archive/docs", "view");
    const plan = AuditActivity.plan(
      snapshot(log.rows, {
        shares: [{ id: "s1", path: "archive/docs", mode: "view" }],
        grants: [
          {
            subjectType: "user",
            subjectId: "alice",
            path: "archive/docs/x.txt",
          },
        ],
      }),
    );
    expect(placed(plan)).toEqual([
      [inside, "archive/docs/x.txt", "access_added"],
      [2, "archive/docs", "link_created"],
      [3, "archive/docs", "link_updated"],
    ]);
    // Changed since it was made, so what it was made as is not known.
    expect(plan.events[1]?.activity).toEqual({
      action: "link_created",
      mode: null,
    });
  });

  test("history goes to Trash and back with its file, and ends where Trash was emptied", () => {
    const log = trail();
    log.granted("notes.txt");
    log.trashed("notes.txt", "t1");
    log.restored("notes.txt", "t1");
    log.granted("draft.txt");
    log.trashed("draft.txt", "t2");
    log.versionRestored("old.txt", "v1");
    log.trashed("old.txt", "t3");
    const plan = AuditActivity.plan(
      snapshot(log.rows, {
        grants: [
          { subjectType: "user", subjectId: "alice", path: "notes.txt" },
        ],
        trash: [
          {
            id: "t2",
            path: "draft.txt",
            deletedAt: 5 * 60_000,
            shares: [],
            grants: [
              { subjectType: "user", subjectId: "alice", path: "draft.txt" },
            ],
          },
        ],
      }),
    );
    expect(placed(plan)).toEqual([
      [1, "notes.txt", "access_added"],
      [2, "notes.txt", "trashed"],
      [3, "notes.txt", "restored"],
      [4, ".nimbus/trash/t2", "access_added"],
      [5, ".nimbus/trash/t2", "trashed"],
    ]);
    expect(plan.skipped).toEqual({ "trash-emptied": 2 });
  });

  test("a link gone without a recorded reason leaves its file's events unplaced", () => {
    const log = trail();
    // Removed outside Nimbus, then new content took its path: the link record went with it.
    log.shareCreated("s1", "report.pdf");
    log.granted("report.pdf");
    const plan = AuditActivity.plan(
      snapshot(log.rows, {
        grants: [
          { subjectType: "user", subjectId: "alice", path: "report.pdf" },
        ],
      }),
    );
    expect(placed(plan)).toEqual([]);
    expect(plan.skipped).toEqual({ "record-vanished": 2 });
  });

  test("a grant gone without a recorded reason leaves events at its path unplaced", () => {
    const log = trail();
    log.granted("plan.txt");
    log.versionRestored("plan.txt", "v1");
    const plan = AuditActivity.plan(snapshot(log.rows));
    expect(placed(plan)).toEqual([]);
    expect(plan.skipped).toEqual({ "record-vanished": 2 });
  });

  test("access removed with a recorded event, or with its person, explains a missing grant", () => {
    const log = trail();
    log.granted("plan.txt");
    log.ungranted("plan.txt");
    log.granted("plan.txt", "gone");
    const plan = AuditActivity.plan(snapshot(log.rows));
    expect(placed(plan)).toEqual([
      [1, "plan.txt", "access_added"],
      [2, "plan.txt", "access_removed"],
      [3, "plan.txt", "access_added"],
    ]);
  });

  test("content that arrived at a path since is not the file those events were about", () => {
    const log = trail();
    log.granted("photo.jpg");
    const uploaded: IdentityEventRow = {
      fileId: 1,
      path: "photo.jpg",
      id: 1,
      at: 10 * 60_000,
      action: "uploaded",
      details: null,
    };
    const plan = AuditActivity.plan(
      snapshot(log.rows, {
        grants: [
          { subjectType: "user", subjectId: "alice", path: "photo.jpg" },
        ],
        identityEvents: [uploaded],
      }),
    );
    expect(placed(plan)).toEqual([]);
    expect(plan.skipped).toEqual({ replaced: 1 });
  });

  test("renames and moves recorded since history began take earlier events along", () => {
    const log = trail();
    log.granted("inbox/a.txt");
    const plan = AuditActivity.plan(
      snapshot(log.rows, {
        grants: [
          { subjectType: "user", subjectId: "alice", path: "album/b.txt" },
        ],
        // Newest first: moved from inbox to album, then renamed from a.txt.
        identityEvents: [
          {
            fileId: 7,
            path: "album/b.txt",
            id: 3,
            at: 20 * 60_000,
            action: "renamed",
            details: { from: "a.txt" },
          },
          {
            fileId: 7,
            path: "album/b.txt",
            id: 2,
            at: 20 * 60_000,
            action: "moved",
            details: { from: "inbox", to: "album" },
          },
        ],
      }),
    );
    expect(placed(plan)).toEqual([[1, "album/b.txt", "access_added"]]);
  });

  test("a turned-off link has the mode it last changed to, and none if it never changed", () => {
    const log = trail();
    log.shareCreated("s1", "a.txt");
    log.shareUpdated("s1", "a.txt", "view");
    log.shareRevoked("s1", "a.txt");
    log.shareCreated("s2", "a.txt");
    log.shareRevoked("s2", "a.txt");
    const plan = AuditActivity.plan(snapshot(log.rows));
    expect(plan.events.map((event) => event.activity)).toEqual([
      { action: "link_created", mode: null },
      { action: "link_updated", mode: "view" },
      { action: "link_removed", mode: "view" },
      { action: "link_created", mode: null },
      { action: "link_removed", mode: null },
    ]);
  });

  test("events from the cutoff on were recorded with history already", () => {
    const log = trail();
    log.shareCreated("s1", "a.txt");
    log.shareRevoked("s1", "a.txt");
    const plan = AuditActivity.plan(snapshot(log.rows, { cutoff: 2 * 60_000 }));
    expect(placed(plan)).toEqual([[1, "a.txt", "link_created"]]);
    expect(plan.events[0]?.actor).toEqual({
      id: "owner",
      name: "Owner",
    });
  });
});
