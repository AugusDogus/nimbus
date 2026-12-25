import { afterEach, expect, test } from "bun:test";
import { queryClient } from "@/lib/trpc";
import { DetailsQueries } from "./details-queries";

const entry = {
  name: "backup.zip",
  path: "Files/backup.zip",
  type: "file",
  permission: "admin" as const,
  fixed: false,
  size: 10,
  mtime: 1,
};
afterEach(() => queryClient.clear());

test("a replaced file does not reuse the SHA-256 of what it held before", () => {
  queryClient.setQueryData(DetailsQueries.hash(entry).queryKey, {
    kind: "ready",
    sha256: "before",
  });
  const cached = (file: typeof entry) =>
    queryClient.getQueryData(DetailsQueries.hash(file).queryKey);
  expect(cached({ ...entry })).toBeDefined();
  expect(cached({ ...entry, mtime: 2 })).toBeUndefined();
  expect(cached({ ...entry, size: 11 })).toBeUndefined();
});
