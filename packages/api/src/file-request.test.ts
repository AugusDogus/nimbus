import { describe, expect, test } from "bun:test";
import { FileRequest } from "./file-request";

describe("FileRequest.maxUploadBytes", () => {
  const received = { files: 1, bytes: 300 };

  test("is null when the owner set no size limit", () => {
    expect(
      FileRequest.maxUploadBytes(
        { maxFileBytes: null, maxTotalBytes: null },
        received,
      ),
    ).toBeNull();
  });

  test("is the owner's per-file limit", () => {
    expect(
      FileRequest.maxUploadBytes(
        { maxFileBytes: 500, maxTotalBytes: null },
        received,
      ),
    ).toBe(500);
  });

  test("is what the owner's total limit leaves, never below zero", () => {
    expect(
      FileRequest.maxUploadBytes(
        { maxFileBytes: null, maxTotalBytes: 1000 },
        received,
      ),
    ).toBe(700);
    expect(
      FileRequest.maxUploadBytes(
        { maxFileBytes: 500, maxTotalBytes: 200 },
        received,
      ),
    ).toBe(0);
  });
});
