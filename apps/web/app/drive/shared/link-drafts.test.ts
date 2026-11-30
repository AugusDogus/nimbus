import { describe, expect, test } from "bun:test";
import { ExpiryDraft, localDateTimeInput } from "./link-expiry";
import { PasswordDraft } from "./link-password";
import { LinkSettingsDraft } from "./link-settings";
import { UploadLinkDraft } from "./upload-link-settings";

const now = new Date("2026-03-01T10:00:00").getTime();
const day = 24 * 60 * 60 * 1000;

describe("ExpiryDraft", () => {
  test("counts a preset in days from the moment it is saved", () => {
    expect(ExpiryDraft.toTimestamp({ kind: "in", days: 7 }, now)).toBe(
      now + 7 * day,
    );
    expect(ExpiryDraft.toTimestamp(ExpiryDraft.never, now)).toBeNull();
  });

  test("opens a saved expiry as its date, which saves back unchanged", () => {
    const at = new Date("2026-04-02T09:30:00").getTime();
    const draft = ExpiryDraft.from(at);
    expect(draft).toEqual({ kind: "on", date: localDateTimeInput(at) });
    expect(ExpiryDraft.toTimestamp(draft, now)).toBe(at);
    expect(ExpiryDraft.from(null)).toEqual(ExpiryDraft.never);
  });

  test("tells choices and dates apart", () => {
    expect(
      ExpiryDraft.same({ kind: "in", days: 1 }, { kind: "in", days: 1 }),
    ).toBe(true);
    expect(
      ExpiryDraft.same({ kind: "in", days: 1 }, { kind: "in", days: 7 }),
    ).toBe(false);
    expect(
      ExpiryDraft.same(
        { kind: "on", date: "2026-04-02T09:30" },
        { kind: "on", date: "2026-04-03T09:30" },
      ),
    ).toBe(false);
  });
});

describe("PasswordDraft", () => {
  test("keeps a password unless one is set or removed", () => {
    expect(PasswordDraft.toUpdate(PasswordDraft.initial(true))).toEqual({
      kind: "keep",
    });
    expect(PasswordDraft.toUpdate(PasswordDraft.initial(false))).toEqual({
      kind: "keep",
    });
    expect(PasswordDraft.toUpdate({ kind: "new", value: "secret-42" })).toEqual(
      { kind: "set", value: "secret-42" },
    );
    expect(PasswordDraft.toUpdate({ kind: "remove" })).toEqual({
      kind: "remove",
    });
  });

  test("sends a password with a new link only when one is set", () => {
    expect(PasswordDraft.toCreate({ kind: "none" })).toEqual({});
    expect(PasswordDraft.toCreate({ kind: "new", value: "secret-42" })).toEqual(
      { password: "secret-42" },
    );
  });
});

describe("link drafts", () => {
  test("a public link's settings save as the server takes them", () => {
    expect(
      LinkSettingsDraft.toSettings(
        {
          expiry: { kind: "in", days: 30 },
          maxDownloads: "10",
          mode: "view",
        },
        now,
      ),
    ).toEqual({ expiresAt: now + 30 * day, maxDownloads: 10, mode: "view" });
    expect(
      LinkSettingsDraft.same(
        LinkSettingsDraft.from({
          expiresAt: null,
          maxDownloads: null,
          mode: "download",
        }),
        LinkSettingsDraft.empty,
      ),
    ).toBe(true);
  });

  test("an upload link's empty limits mean none, and megabytes become bytes", () => {
    expect(
      UploadLinkDraft.toSettings(
        {
          ...UploadLinkDraft.empty,
          note: "  ",
          maxFiles: "20",
          maxTotalMegabytes: "500",
        },
        now,
      ),
    ).toEqual({
      expiresAt: null,
      note: null,
      maxFileBytes: null,
      maxFiles: 20,
      maxTotalBytes: 500 * 1024 * 1024,
    });
  });
});
