import { describe, expect, it } from "bun:test";
import { FileInspection } from "./file-inspection";

describe("FileInspection", () => {
  it("accepts the endpoint's answers", () => {
    const archive: FileInspection = {
      type: "archive",
      listing: {
        type: "entries",
        entries: [{ name: "Design/a.txt", type: "file", size: 3, mtime: null }],
        truncated: "time",
      },
      downloads: false,
    };
    expect(FileInspection.parse(archive)).toEqual(archive);
    const cutShort: FileInspection = {
      ...archive,
      listing: { type: "entries", entries: [], truncated: "damaged" },
    };
    expect(FileInspection.parse(cutShort)).toEqual(cutShort);
    const bytes: FileInspection = {
      type: "bytes",
      size: 2,
      mtime: 1,
      label: "Windows executable",
      head: "TVo=",
    };
    expect(FileInspection.parse({ ...bytes, head: null })).toMatchObject({
      head: null,
    });
    expect(FileInspection.parse(bytes)).toEqual(bytes);
    expect(
      FileInspection.parse({
        type: "archive",
        listing: { type: "compressed", name: "Budget.csv", size: null },
        downloads: true,
      }),
    ).toMatchObject({ listing: { name: "Budget.csv" } });
  });

  it("refuses anything else", () => {
    for (const body of [
      null,
      { type: "bytes", size: "2", mtime: 1, label: "", head: "" },
      { type: "bytes", size: 2, mtime: 1, head: "" },
      {
        type: "archive",
        listing: {
          type: "entries",
          entries: [{ name: "a", type: "socket", size: 1, mtime: 1 }],
          truncated: null,
        },
        downloads: true,
      },
    ])
      expect(() => FileInspection.parse(body)).toThrow();
  });

  it("finds the inspect endpoint of the drive's and a public link's previews", () => {
    expect(
      FileInspection.endpoint("/api/files/download?path=a%2Fb.zip&preview=1"),
    ).toBe("/api/files/inspect?path=a%2Fb.zip");
    expect(
      FileInspection.endpoint("/api/share/abc/?path=b.zip&preview=1"),
    ).toBeNull();
    expect(FileInspection.endpoint("/api/share/abc?path=&preview=1")).toBe(
      "/api/share/abc/inspect?path=",
    );
  });
});
