import * as Effect from "effect/Effect";
import type { Share } from "@nimbus/api/drive-store";
import { DriveRefusal, resolve } from "@nimbus/api/drive-runtime";
import { isWithinPath } from "@nimbus/api/safe-path";

export const resolveChild = Effect.fn("SharedTarget.resolveChild")(function* (
  share: Share,
  child: string,
) {
  const target = yield* resolve([share.path, child].filter(Boolean).join("/"));
  if (!isWithinPath(share.path, target.relative))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message: "This path is outside the shared folder.",
    });
  return target;
});

export const resolveArchive = Effect.fn("SharedTarget.resolveArchive")(
  function* (share: Share, unlocked: boolean, child: string) {
    if (!unlocked)
      return yield* new DriveRefusal({
        code: "FORBIDDEN",
        message:
          "This link now needs its password again, so the download was stopped.",
      });
    if (share.mode === "view")
      return yield* new DriveRefusal({
        code: "FORBIDDEN",
        message:
          "This link now allows previews only, so the download was stopped. Ask the owner for a download link.",
      });
    return yield* resolveChild(share, child);
  },
);
