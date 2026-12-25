import * as Predicate from "effect/Predicate";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import {
  BUILT_IN,
  UpdateRefusal,
  type UpdateSettings,
} from "../contracts/updates";
import { ReleaseFiles, type ReleaseState } from "../updates/release-files";

export class UpdateStorage extends Context.Service<
  UpdateStorage,
  {
    readonly read: () => Effect.Effect<ReleaseState, UpdateRefusal>;
    readonly write: (state: ReleaseState) => Effect.Effect<void, UpdateRefusal>;
  }
>()("@nimbus/web/server/implementation/update-state/UpdateStorage") {}

type Change = (current: ReleaseState) => ReleaseState | UpdateRefusal;

export const makeUpdateState = Effect.fn("UpdateState.make")(function* ({
  builtIn,
  untrusted,
  log,
}: UpdateSettings) {
  const storage = yield* UpdateStorage;
  const read = yield* Effect.result(
    untrusted ? new UpdateRefusal({ message: untrusted }) : storage.read(),
  );
  const problem = Result.isFailure(read)
    ? `${read.failure.message} Until then Nimbus installs no update and rolls nothing back: without its record of what ran, it cannot tell an update from a downgrade.`
    : null;
  if (Result.isFailure(read)) log(read.failure.message);
  let state = Result.isSuccess(read) ? read.success : ReleaseFiles.empty();
  let unrecorded: string | null = null;
  let reservedButNeverRan: number | null = null;
  const writes = yield* Semaphore.make(1);
  const sequence = builtIn.build?.sequence ?? 0;
  const key = builtIn.build && ReleaseFiles.watermarkKey(builtIn.build);
  const watermark = () =>
    Math.max(sequence, key ? (state.watermarks[key] ?? 0) : 0);

  const highestNotReinstallable = () => {
    const highest = watermark();
    return reservedButNeverRan === highest ? highest - 1 : highest;
  };

  const raised = (current: ReleaseState, build: number) =>
    key
      ? {
          ...current,
          watermarks: {
            ...current.watermarks,
            [key]: Math.max(sequence, current.watermarks[key] ?? 0, build),
          },
        }
      : current;

  const commit = Effect.fn("UpdateState.commit")(function* (change: Change) {
    if (problem) return yield* new UpdateRefusal({ message: problem });
    const next = change(state);
    if (Predicate.isTagged(next, "UpdateRefusal")) return yield* next;
    if (next === state) return;
    yield* storage.write(next);
    state = next;
  }, Effect.uninterruptible);

  const save = Effect.fn("UpdateState.save")((change: Change) =>
    writes.withPermit(commit(change)),
  );

  const record = Effect.fn("UpdateState.record")((change: Change) =>
    commit(change).pipe(
      Effect.tapError(({ message }) =>
        Effect.sync(() => {
          unrecorded ??= `Nimbus could not record which release runs (${message}), so it installs and rolls back nothing until it restarts; the running release keeps serving.`;
        }),
      ),
      writes.withPermit,
      Effect.uninterruptible,
    ),
  );

  const rollbackTarget = Effect.fn("UpdateState.rollbackTarget")(function* () {
    const off = problem ?? unrecorded;
    if (off) return yield* new UpdateRefusal({ message: off });
    if (state.previous === null && state.current === null)
      return yield* new UpdateRefusal({
        message:
          "There is no earlier release to roll back to: the built-in release runs and nothing ran before it.",
      });
    return state.previous ?? BUILT_IN;
  }, writes.withPermit);

  return {
    get: () => state,
    problem,
    blocked: () => problem ?? unrecorded,
    watermark,
    highestNotReinstallable,
    raised,
    started: (build: number) => {
      if (reservedButNeverRan === build) reservedButNeverRan = null;
    },
    save,
    record,
    rollbackTarget,
    recordFloor: Effect.fn("UpdateState.recordFloor")(() =>
      record((current) =>
        key && sequence > (current.watermarks[key] ?? 0)
          ? raised(current, sequence)
          : current,
      ),
    ),
    reserve: Effect.fn("UpdateState.reserve")((build: number) =>
      save((current) =>
        build <= highestNotReinstallable()
          ? new UpdateRefusal({
              message: `Build ${build} was installed but is no longer newer than what ran here meanwhile (build ${watermark()}), so it was not started.`,
            })
          : raised(current, build),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            reservedButNeverRan = build;
          }),
        ),
      ),
    ),
  };
});
