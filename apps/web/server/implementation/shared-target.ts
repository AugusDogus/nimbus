import * as Effect from "effect/Effect";
import type { Share } from "@nimbus/api/drive-store";
import { Drive, DriveRefusal, resolve } from "@nimbus/api/drive-runtime";
import type { LinkTargets } from "@nimbus/api/link-targets";
import { isWithinPath } from "@nimbus/api/safe-path";
import { SharedPaths } from "../shared-paths";

const outside = () =>
  new DriveRefusal({
    code: "FORBIDDEN",
    message: "This path is outside the shared folder.",
  });

export const resolveChild = Effect.fn("SharedTarget.resolveChild")(function* (
  share: Pick<Share, "targets">,
  open: LinkTargets,
  child: string,
) {
  let target: string | undefined = open[0];
  let rest = child;
  if (SharedPaths.lists(share)) {
    if (child === "") return { kind: "items" } as const;
    const slash = child.indexOf("/");
    const name = slash === -1 ? child : child.slice(0, slash);
    rest = slash === -1 ? "" : child.slice(slash + 1);
    target = SharedPaths.named(share, open, name);
  }
  if (target === undefined) return yield* outside();
  const drive = yield* Drive;
  const located = yield* drive.locate([target, rest].filter(Boolean).join("/"));
  if (!isWithinPath(target, located.relative)) return yield* outside();
  const entry = yield* resolve(located.relative);
  return { kind: "entry", target: entry, within: target } as const;
});

export const resolveArchive = Effect.fn("SharedTarget.resolveArchive")(
  function* (
    share: Pick<Share, "targets" | "mode">,
    open: LinkTargets,
    unlocked: boolean,
    child: string,
  ) {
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
    return yield* resolveChild(share, open, child);
  },
);
