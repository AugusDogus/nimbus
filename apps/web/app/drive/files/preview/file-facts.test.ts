import { expect, test } from "bun:test";
import { FileFacts } from "./file-facts";

test("says when something happened briefly", () => {
  const now = new Date(2026, 10, 29, 15, 0).getTime();
  expect(FileFacts.when(now - 20_000, now)).toBe("Just now");
  expect(FileFacts.when(now - 5 * 60_000, now)).toBe("5 min ago");
  expect(FileFacts.when(now - 2 * 3_600_000, now)).toBe("2 h ago");
  expect(FileFacts.when(new Date(2026, 10, 28, 9).getTime(), now)).toBe(
    "Yesterday",
  );
  expect(FileFacts.when(new Date(2026, 10, 3).getTime(), now)).toBe(
    new Date(2026, 10, 3).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    }),
  );
});

test("formats lengths, rates and exposure as people read them", () => {
  expect(FileFacts.duration(24)).toBe("0:24");
  expect(FileFacts.duration(3725)).toBe("1:02:05");
  expect(FileFacts.bitrate(16_000_000)).toBe("16 Mb/s");
  expect(FileFacts.bitrate(3_200_000)).toBe("3.2 Mb/s");
  expect(FileFacts.bitrate(256_000)).toBe("256 kb/s");
  expect(FileFacts.codec("hevc")).toBe("HEVC");
  expect(FileFacts.codec("pcm_s16le")).toBe("PCM");
  expect(FileFacts.channels("stereo", 48_000)).toBe("Stereo, 48 kHz");
  expect(FileFacts.exposure({ seconds: 1 / 250, fNumber: 8, iso: 100 })).toBe(
    "1/250 s · f/8 · ISO 100",
  );
  expect(FileFacts.pageSize({ width: 612, height: 792 })).toBe(
    "Letter, 8.5 × 11 in",
  );
  expect(FileFacts.pageSize({ width: 842, height: 595 })).toBe(
    "A4, 297 × 210 mm",
  );
});

test("keeps a photo's taken time as its camera's clock showed it", () => {
  expect(
    FileFacts.taken({ local: "2026-07-30T19:42:05", offset: "+02:00" }),
  ).toContain("7:42");
});

test("names a text file's line endings", () => {
  expect(FileFacts.lineEndings("a\nb\n")).toBe("LF");
  expect(FileFacts.lineEndings("a\r\nb\r\n")).toBe("CRLF");
  expect(FileFacts.lineEndings("a\r\nb\n")).toBe("Mixed");
  expect(FileFacts.lineEndings("one line")).toBeNull();
  expect(FileFacts.encoding("utf-16")).toBe("UTF-16");
});

test("writes the meta line from what is known", () => {
  expect(
    FileFacts.metaLine(
      "Beach day.mp4",
      48 * 1024 * 1024,
      {
        kind: "video",
        duration: 24,
        width: 1920,
        height: 1080,
        frameRate: 30,
        videoCodec: "h264",
        audioCodec: "aac",
        bitrate: 16_000_000,
        rotation: null,
      },
      undefined,
    ),
  ).toBe("MP4 · 48 MB · 1920 × 1080 · 0:24");
  expect(FileFacts.metaLine("README", null, { kind: "none" }, undefined)).toBe(
    "File",
  );
  // A name without an extension takes the kind its bytes showed: text, once read as text.
  const text = {
    type: "text",
    text: "Two lines.\nOf text.",
    size: 19,
    truncated: false,
    encoding: "utf-8",
    etag: null,
  } as const;
  expect(FileFacts.metaLine("README", 19, { kind: "none" }, text)).toBe(
    "Text · 19 B",
  );
  expect(
    FileFacts.metaLine("README", 19, { kind: "none" }, { type: "not-text" }),
  ).toBe("File · 19 B");
  // An extension still names it.
  expect(FileFacts.metaLine("notes.md", 19, { kind: "none" }, text)).toBe(
    "MD · 19 B",
  );
});

test("describes events without naming what the reader may not see", () => {
  expect(
    FileFacts.activityText({ kind: "moved", from: null, to: "Album" }),
  ).toBe("moved it to Album");
  expect(FileFacts.activityText({ kind: "moved", from: null, to: null })).toBe(
    "moved it",
  );
  expect(
    FileFacts.activityText({
      kind: "access_added",
      subject: "Sam",
      permission: "write",
    }),
  ).toBe("gave Sam edit access");
  expect(
    FileFacts.activityText({ kind: "link_created", mode: "view", others: 0 }),
  ).toBe("created a view-only link");
  expect(
    FileFacts.activityText({ kind: "link_removed", mode: null, others: 0 }),
  ).toBe("turned off a link");
  expect(
    FileFacts.activityText({
      kind: "link_created",
      mode: "download",
      others: 2,
    }),
  ).toBe("created a download link to this and 2 other items");
  expect(
    FileFacts.activityText({ kind: "link_item_removed", mode: "view" }),
  ).toBe("removed it from a view-only link");
});

test("states a link's expiry, password and use", () => {
  const now = new Date(2026, 10, 29).getTime();
  expect(
    FileFacts.linkFacts(
      {
        kind: "managed",
        id: "1",
        token: "t",
        mode: "view",
        expiresAt: null,
        passwordProtected: true,
        downloadCount: 3,
        maxDownloads: 10,
        madeBy: null,
        others: 0,
      },
      now,
    ),
  ).toEqual(["No expiry", "Password", "3 of 10 opens"]);
  expect(
    FileFacts.linkFacts(
      {
        kind: "managed",
        id: "2",
        token: "t",
        mode: "download",
        expiresAt: null,
        passwordProtected: false,
        downloadCount: 12,
        maxDownloads: null,
        others: 0,
        madeBy: "Sam",
      },
      now,
    ),
  ).toEqual(["By Sam", "No expiry", "12 opens"]);
});
