import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { DriveRefusal, type DriveFailure } from "../contracts/drive";
import { VersionConflict, type FileVersion } from "../contracts/versions";
import type { ContentDrive, ReplacementResult } from "../file-versions";
import type { VacantClaim } from "../vacant-path";
import type { Access } from "../access";
import { authorize } from "./access";
import { Drive, existing, io } from "./drive";

export const requireFile = Effect.fn("Versions.requireFile")(function* (
  requested: string,
) {
  const target = yield* existing(requested);
  if (!target.stats.isFile())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Folders have no version history. Choose a file.",
    });
  return target;
});

export const readableFile = Effect.fn("Versions.readableFile")(function* (
  access: Pick<Access, "can">,
  requested: string,
) {
  const drive = yield* Drive;
  const target = yield* drive.locate(requested);
  yield* authorize(access, target.relative, "read");
  return yield* requireFile(target.relative);
});

export type Replacement = {
  readonly drive: ContentDrive;
  readonly dataRoot: string;
  readonly path: string;
  readonly incoming: string;
  readonly archivedBy: string | null;
  readonly now?: number;
};

type Metadata = { size: bigint; mtimeMs: bigint; mtimeNs: bigint };
type Step<A> = Effect.Effect<A, DriveFailure>;

export class Versions extends Context.Service<
  Versions,
  {
    readonly id: Effect.Effect<string>;
    readonly target: string;
    readonly name: string;
    readonly stat: Step<Metadata | null>;
    readonly claim: Step<VacantClaim>;
    readonly publish: Step<void>;
    readonly preserve: (id: string, now: number) => Step<void>;
    readonly discard: (id: string) => Step<void>;
    readonly remove: (versions: readonly FileVersion[]) => Step<void>;
    readonly maxCount: number;
  }
>()("@nimbus/api/implementation/versions") {}

export const replace = Effect.fn("Versions.replace")(function* (
  input: Replacement,
): Effect.fn.Return<
  ReplacementResult,
  DriveFailure | VersionConflict,
  Versions
> {
  const host = yield* Versions;
  const store = input.drive.versions;
  const now = input.now ?? (yield* Clock.currentTimeMillis);
  const previous = yield* host.stat;
  if (!previous) {
    const claim = yield* host.claim;
    if (claim.kind === "occupied")
      return yield* new VersionConflict({
        message: `${host.target} is not a regular file, so Nimbus did not replace it. Callers refuse folders and special files before committing; nothing was changed and the new content is still staged.`,
      });
    yield* host.publish;
    return { kind: "created" };
  }
  if (previous.size === BigInt(0)) {
    yield* host.publish;
    return { kind: "replaced", version: null };
  }
  const version: FileVersion = {
    id: yield* host.id,
    path: input.path,
    name: host.name,
    size: Number(previous.size),
    modifiedAt: Number(previous.mtimeMs),
    archivedAt: now,
    archivedBy: input.archivedBy,
  };
  yield* host.preserve(version.id, yield* Clock.currentTimeMillis);
  const latest = yield* host.stat;
  if (
    !latest ||
    latest.size !== previous.size ||
    latest.mtimeNs !== previous.mtimeNs
  ) {
    yield* host.discard(version.id);
    return yield* new VersionConflict({
      message: `${host.target} changed while its previous version was being saved. Nothing was replaced and the new content is still staged; try saving again.`,
    });
  }
  yield* io("record previous version", () => store.add(version));
  yield* host.publish.pipe(
    Effect.tapError(() =>
      io("roll back version record", () => store.remove([version.id])).pipe(
        Effect.andThen(host.discard(version.id)),
      ),
    ),
  );
  const history = yield* io("list previous versions", () =>
    store.list(input.path),
  );
  const excess = history.slice(host.maxCount);
  if (excess.length) {
    const removed = yield* io("trim version history", () =>
      store.remove(excess.map((entry) => entry.id)),
    );
    yield* host.remove(removed);
  }
  return { kind: "replaced", version };
}, Effect.uninterruptible);
