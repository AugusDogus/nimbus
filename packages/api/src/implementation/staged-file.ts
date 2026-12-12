import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { Access } from "../access";
import type { FileEntry, SafePath } from "../contracts/drive";
import type { StagedFile } from "../file-content";
import { withMutation, type MutationCredentials } from "../file-mutations";
import { replaceContent, type ContentDrive } from "../file-versions";
import { Staging } from "../staging";
import { Drive, check, entry, existing, io, resolve } from "./drive";

export type Credentials = MutationCredentials & {
  readonly authorize: () => Promise<Access>;
  readonly drive: ContentDrive;
};

type Publish = (
  target: SafePath,
  access: Access,
  replaced: boolean,
  ts: number,
) => void;

const write = Effect.fn("StagedFile.write")(function* (
  credentials: Credentials,
  relative: string,
  staged: StagedFile,
  accepts: (current: FileEntry | null) => boolean,
  publish: Publish,
) {
  const drive = yield* Drive;
  const access = yield* io("reload write permissions", () =>
    credentials.authorize(),
  );
  yield* check("authorize staged file", () =>
    access.require(relative, "write"),
  );
  const target = yield* resolve(relative);
  const current = yield* entry(relative).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? Effect.succeed(null) : error,
    }),
  );
  if (current?.type === "dir") return { kind: "is_directory" } as const;
  if (!(yield* check("verify write condition", () => accepts(current))))
    return { kind: "precondition_failed", current } as const;
  const parent = relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
  const folder = yield* existing(parent).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? Effect.succeed(null) : error,
    }),
  );
  if (!folder?.stats.isDirectory()) return { kind: "missing_parent" } as const;
  const dataRoot = drive.root();
  yield* Effect.acquireUseRelease(
    io("stage content on destination filesystem", () =>
      Staging.onFilesystemOf(dataRoot, staged.path, target.absolute),
    ),
    (incoming) =>
      replaceContent({
        drive: credentials.drive,
        dataRoot,
        path: target.relative,
        incoming: incoming.path,
        archivedBy: access.user.id,
      }),
    (incoming) => Effect.promise(() => incoming.discard()),
  );
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish file change", () =>
    publish(target, access, current !== null, ts),
  );
  return {
    kind: current ? "replaced" : "created",
    entry: yield* entry(relative),
  } as const;
});

export const commit = Effect.fn("StagedFile.commit")(function* (
  credentials: Credentials,
  requested: string,
  staged: StagedFile,
  accepts: (current: FileEntry | null) => boolean,
  publish: Publish,
) {
  const { relative } = yield* resolve(requested);
  return yield* withMutation(
    [relative],
    credentials,
    write(credentials, relative, staged, accepts, publish),
  );
});
