import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { HandoverRefusal } from "../contracts/supervisor";
import { BUILT_IN, type UpdateRefusal } from "../contracts/updates";
import type {
  HandoverReport,
  HandoverReservation,
  Release,
  Supervisor,
} from "../supervisor/supervisor";
import type { UpdateAudit } from "../supervisor/update-protocol";
import type { makeUpdater } from "../updates/updater";

export class SupervisorHost extends Context.Service<
  SupervisorHost,
  {
    readonly supervisor: Pick<Supervisor, "status" | "reserve" | "handover">;
    readonly updater: Pick<
      Effect.Success<ReturnType<typeof makeUpdater>>,
      | "check"
      | "install"
      | "prune"
      | "markPending"
      | "clearPending"
      | "blocked"
      | "rollbackTarget"
      | "status"
      | "setSchedule"
      | "markAutomatic"
      | "scheduling"
    > & {
      readonly resolve: (
        name: string,
      ) => Effect.Effect<Pick<Release, "root">, UpdateRefusal>;
    };
    readonly prepared: Map<string, Release>;
    readonly installed: (name: string) => boolean;
    readonly readyTimeoutSeconds: number;
    readonly audit: (pid: number, entry: UpdateAudit) => void;
    readonly logPruneFailure: (name: string, cause: unknown) => void;
    readonly log: (line: string) => void;
  }
>()("@nimbus/web/server/implementation/supervisor-handovers/SupervisorHost") {}

type Handover = Effect.Effect<HandoverReport, HandoverRefusal>;

const refused = ({ message }: Pick<UpdateRefusal, "message">) =>
  new HandoverRefusal({ kind: "update-failed", message });

export const outcome = Effect.match({
  onSuccess: (value: HandoverReport) => ({ ok: true, value }) as const,
  onFailure: ({ kind, message }: HandoverRefusal) =>
    ({ ok: false, error: { kind, message } }) as const,
});

export const makeHandovers = Effect.fn("Supervisor.makeHandovers")(
  function* () {
    const { supervisor, updater, prepared, installed, log, logPruneFailure } =
      yield* SupervisorHost;
    const reserve = Effect.gen(function* () {
      const reservation = supervisor.reserve();
      if (!reservation.ok) return yield* new HandoverRefusal(reservation.error);
      return reservation.value;
    });
    const reserved = (step: (reservation: HandoverReservation) => Handover) =>
      Effect.acquireUseRelease(reserve, step, (reservation) =>
        Effect.sync(() => reservation.release()),
      );

    const start = Effect.fn("Supervisor.startCandidate")(function* (
      target: string | Release | null,
      reservation: HandoverReservation,
    ) {
      const result = yield* Effect.promise(() =>
        supervisor.handover(target, reservation),
      );
      if (!result.ok) return yield* new HandoverRefusal(result.error);
      return result.value;
    }, Effect.uninterruptible);

    const verified = Effect.fn("Supervisor.startInstalled")(function* (
      name: string,
      reservation: HandoverReservation,
    ) {
      const off = updater.blocked();
      if (off) return yield* refused({ message: off });
      prepared.delete(name);
      const { root } = yield* updater.resolve(name).pipe(
        Effect.mapError(({ message }) =>
          refused({
            message: `Release ${name} was not started: ${message}. Nothing was changed; the running release keeps serving.`,
          }),
        ),
      );
      const release = { name, root };
      prepared.set(name, release);
      // external: A full restart may migrate before activation. Retain pending through shutdown or a restart failure.
      yield* updater.markPending(name).pipe(Effect.mapError(refused));
      const result = yield* Effect.result(start(release, reservation));
      if (Result.isSuccess(result)) return result.success;
      if (result.failure.kind === "busy")
        return yield* refused({
          message: `Release ${name} is installed and recorded as the one to start, but the supervisor was stopping or not serving in time, so it was not started now; it starts when the container next starts.`,
        });
      const now = supervisor.status();
      if (now.phase === "serving" && now.active?.release !== name)
        yield* updater.clearPending(name).pipe(
          Effect.catchTags({
            UpdateRefusal: ({ message }) => Effect.sync(() => log(message)),
          }),
        );
      return yield* result.failure;
    }, Effect.uninterruptible);

    const restart = Effect.fn("Supervisor.restart")((name: string | null) =>
      reserved((reservation) =>
        name !== null &&
        name !== BUILT_IN &&
        /^[\w][\w.-]{0,63}$/.test(name) &&
        installed(name)
          ? verified(name, reservation)
          : start(name, reservation),
      ),
    );

    const install = Effect.fn("Supervisor.install")(function* (
      reservation: HandoverReservation,
    ) {
      const name = yield* updater.install().pipe(Effect.mapError(refused));
      const report = yield* verified(name, reservation);
      const { active, draining } = supervisor.status();
      yield* updater
        .prune(
          [active, ...draining].flatMap((worker) =>
            worker ? [worker.release] : [],
          ),
        )
        .pipe(
          Effect.catchTags({
            UpdateFailure: ({ cause }) =>
              Effect.sync(() => logPruneFailure(name, cause)),
          }),
        );
      return report;
    }, Effect.uninterruptible);

    const rollback = Effect.fn("Supervisor.rollback")(function* (
      reservation: HandoverReservation,
    ) {
      const name = yield* updater
        .rollbackTarget()
        .pipe(Effect.mapError(refused));
      if (name === BUILT_IN) return yield* start(BUILT_IN, reservation);
      if (!installed(name))
        return yield* refused({
          message: `The release that ran before, ${name}, is not installed any more, so there is nothing to roll back to. Nothing was changed; the running release keeps serving.`,
        });
      return yield* verified(name, reservation);
    });
    return {
      restart,
      change: (kind: "install" | "rollback") =>
        reserved(kind === "install" ? install : rollback),
    };
  },
);
