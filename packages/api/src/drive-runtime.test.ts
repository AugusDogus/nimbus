import { expect, test } from "bun:test";
import { TRPCError } from "@trpc/server";
import { VersionConflict } from "./contracts/versions";
import { DriveFailure, driveError } from "./drive-runtime";

test("a file changed while it was being saved is a conflict to retry, without its host path", () => {
  const conflict = new VersionConflict({
    message: "/srv/drive/doc.txt changed while its version was being saved.",
  });
  for (const failure of [
    conflict,
    new DriveFailure({ operation: "replace upload", cause: conflict }),
  ]) {
    const error = driveError(failure);
    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({
      code: "CONFLICT",
      message:
        "This file changed on the server while it was being saved, so nothing was replaced. Try again.",
      cause: conflict,
    });
  }
});
