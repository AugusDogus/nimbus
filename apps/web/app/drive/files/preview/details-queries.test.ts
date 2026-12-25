import { afterEach, expect, test } from "bun:test";
import { queryClient } from "@/lib/trpc";
import { refreshPublicLinks } from "../../shared/refresh-public-links";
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

test("a changed public link makes every file's sharing details load again", async () => {
  const { queryKey } = DetailsQueries.sharing(entry.path);
  queryClient.setQueryData(queryKey, { kind: "viewer", permission: "read" });
  await refreshPublicLinks();
  expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
});
