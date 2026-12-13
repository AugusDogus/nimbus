import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type { HandoverEvent } from "../supervisor/handover-stream";
import type { SupervisorMessage } from "../supervisor/protocol";
import {
  UpdateRequestLimits,
  type UpdateOutcome,
  type UpdatePanel,
  type UpdateRequest,
} from "../supervisor/update-protocol";
import { UpdateSchedule } from "../updates/update-schedule";
import { makeHandovers, SupervisorHost, outcome } from "./supervisor-handovers";

type Operation = Pick<UpdateOutcome, "kind" | "by"> & { startedAt: number };
type Follow = (event: HandoverEvent) => void;

export const makeSupervisorUpdates = Effect.fn("Supervisor.makeUpdates")(
  function* () {
    const { supervisor, updater, audit, log, readyTimeoutSeconds } =
      yield* SupervisorHost;
    const handovers = yield* makeHandovers();
    const answered = new Map<UpdateRequest["kind"], number[]>();
    let updating: Operation | null = null;
    let lastOutcome: UpdateOutcome | null = null;

    function operationNow(time: number) {
      if (!updating) return null;
      const now = supervisor.status();
      return {
        kind: updating.kind,
        by: updating.by,
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(updating.startedAt)),
        stage: now.phase === "serving" ? "preparing" : now.phase,
        seconds: Math.round((time - updating.startedAt) / 1000),
        starting: now.starting
          ? { release: now.starting.release, pid: now.starting.pid }
          : null,
        readyTimeoutSeconds,
      };
    }
    function panel(time: number): UpdatePanel {
      return {
        ...updater.status(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        operation: operationNow(time),
        lastOutcome,
      };
    }
    const busy = (current: Operation) =>
      `An ${current.kind === "install" ? "update" : "rollback"} is already under way; wait until it has finished, then try again.`;

    const progress = Effect.fn("Supervisor.progress")(function* (tell: Follow) {
      const now = operationNow(yield* Clock.currentTimeMillis);
      if (now)
        tell({
          kind: "progress",
          seconds: now.seconds,
          phase: now.stage,
          starting: now.starting,
        });
    });

    const perform = Effect.fn("Supervisor.perform")(function* (
      operation: Operation,
      tell?: Follow,
    ) {
      const { kind, by } = operation;
      tell?.({ kind: "started", release: null, readyTimeoutSeconds });
      if (tell)
        yield* progress(tell).pipe(
          Effect.repeat(Schedule.fixed("2 seconds")),
          Effect.delay("2 seconds"),
          Effect.forkScoped,
        );
      const result = yield* handovers.change(kind).pipe(outcome);
      const active = supervisor.status().active;
      const release = active?.release ?? "";
      const message = result.ok
        ? `${kind === "install" ? "Updated" : "Rolled back"} to ${result.value.to}.`
        : result.error.message;
      lastOutcome = {
        kind,
        by,
        ok: result.ok,
        release,
        message,
        at: DateTime.formatIso(yield* DateTime.now),
      };
      if (by === "schedule" && active)
        audit(active.pid, {
          action:
            kind === "install"
              ? result.ok
                ? "update.installed"
                : "update.install_failed"
              : result.ok
                ? "update.rolled_back"
                : "update.rollback_failed",
          release,
          message,
        });
      tell?.(
        result.ok
          ? { kind: "done", ok: true, report: result.value }
          : { kind: "done", ok: false, error: result.error },
      );
      return result;
    }, Effect.scoped);

    const change = Effect.fn("Supervisor.change")(function* (
      kind: Operation["kind"],
      by: Operation["by"] = "administrator",
      follow?: { event: Follow; deny: (message: string) => void },
    ) {
      const startedAt = yield* Clock.currentTimeMillis;
      if (updating) {
        const message = busy(updating);
        follow?.deny(message);
        return { ok: false, error: { kind: "busy", message } } as const;
      }
      updating = { kind, by, startedAt };
      return yield* perform(updating, follow?.event).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            updating = null;
          }),
        ),
      );
    }, Effect.uninterruptible);

    function withinLimit(kind: UpdateRequest["kind"], now: number) {
      const { count, windowMs } = UpdateRequestLimits[kind];
      const recent = (answered.get(kind) ?? []).filter(
        (at) => now - at < windowMs,
      );
      answered.set(kind, recent);
      if (recent.length >= count) return false;
      recent.push(now);
      return true;
    }

    const answer = Effect.fn("Supervisor.answerUpdate")(function* (
      reply: (message: SupervisorMessage) => void,
      id: number,
      request: UpdateRequest,
    ) {
      const deny = (message: string) =>
        reply({ kind: "update-answer", id, answer: { ok: false, message } });
      if (!withinLimit(request.kind, yield* Clock.currentTimeMillis))
        return deny(
          "Too many update requests in a short time, so this one was not carried out. Nothing was changed; wait a minute and try again.",
        );
      if (request.kind === "install" || request.kind === "rollback") {
        yield* change(request.kind, "administrator", {
          deny,
          event: (event) => reply({ kind: "update-event", id, event }),
        });
        return;
      }
      if (request.kind === "check" || request.kind === "schedule") {
        const applied = yield* Effect.result(
          request.kind === "check"
            ? Effect.asVoid(updater.check())
            : updater.setSchedule({ mode: request.mode, hour: request.hour }),
        );
        if (Result.isFailure(applied)) return deny(applied.failure.message);
      }
      reply({
        kind: "update-answer",
        id,
        answer: { ok: true, panel: panel(yield* Clock.currentTimeMillis) },
      });
    });

    const due = DateTime.now.pipe(
      Effect.map((now) =>
        UpdateSchedule.due({
          now: DateTime.toDateUtc(now),
          ...updater.scheduling(),
        }),
      ),
    );
    const scheduled = Effect.fn("Supervisor.scheduled")(function* () {
      if (updating || supervisor.status().phase === "stopping") return;
      const status = updater.status();
      if (status.unavailable || status.source.kind === "off") return;
      let next = yield* due;
      if (next?.kind === "check") {
        const checked = yield* Effect.result(updater.check());
        if (Result.isFailure(checked))
          log(`the scheduled check failed: ${checked.failure.message}`);
        next = yield* due;
      }
      if (
        next?.kind !== "install" ||
        updating ||
        supervisor.status().phase === "stopping"
      )
        return;
      const marked = yield* Effect.result(updater.markAutomatic(next.day));
      if (Result.isFailure(marked))
        return log(
          `the scheduled install did not start: ${marked.failure.message}`,
        );
      log(
        "installing the offered release at the quiet hour, as the schedule says",
      );
      yield* change("install", "schedule");
    });
    const watch = Effect.fn("Supervisor.watchSchedule")(function* () {
      // external: Timers stop with the control socket. Like an IPC install, work already admitted cannot extend the worker drain deadline.
      const tick = scheduled().pipe(
        Effect.forkDetach({ startImmediately: true }),
        Effect.asVoid,
      );
      yield* tick.pipe(Effect.delay("1 minute"), Effect.forkScoped);
      yield* tick.pipe(
        Effect.repeat(Schedule.fixed("10 minutes")),
        Effect.delay("10 minutes"),
        Effect.forkScoped,
      );
    });
    return { answer, change, restart: handovers.restart, watch };
  },
);
