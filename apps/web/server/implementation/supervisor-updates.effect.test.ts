import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { requestClock } from "../testing/request-clock";
import { UpdateRefusal, type UpdateStatus } from "../contracts/updates";
import type { SupervisorMessage } from "../supervisor/protocol";
import type { Release, Supervisor } from "../supervisor/supervisor";
import type { UpdateAudit } from "../supervisor/update-protocol";
import { SupervisorHost } from "./supervisor-handovers";
import { makeSupervisorUpdates } from "./supervisor-updates";

function harness(onAudit: () => void = () => undefined) {
  const steps: string[] = [];
  const reports: UpdateAudit[] = [];
  const prepared = new Map<string, Release>();
  const report = {
    from: "built-in",
    to: "next",
    readyMs: 2,
    draining: null,
    fullRestart: null,
  };
  const status: UpdateStatus = {
    running: { name: "built-in", sequence: null, commit: null },
    channel: null,
    source: { kind: "url", url: "https://example.test/", origin: "configured" },
    unavailable: null,
    lastCheck: null,
    available: null,
    previous: null,
    schedule: { mode: "notify", hour: 0 },
  };
  const supervisor: Pick<Supervisor, "status" | "reserve" | "handover"> = {
    status: () => ({
      run: { id: "run-0123456789abcdef", startedAt: 1 },
      phase: "serving",
      active: { release: "built-in", pid: 1, since: "" },
      starting: null,
      draining: [],
      recovering: [],
    }),
    reserve: () => {
      steps.push("reserve");
      return {
        ok: true,
        value: { token: Symbol(), release: () => void steps.push("release") },
      };
    },
    handover: async (release) => {
      expect(release).toEqual({ name: "next", root: "/verified" });
      steps.push("handover");
      return { ok: true, value: report };
    },
  };
  const record = (step: string) => Effect.sync(() => void steps.push(step));
  const updater = {
    blocked: () => null,
    install: () => record("install").pipe(Effect.as("next")),
    resolve: () => record("resolve").pipe(Effect.as({ root: "/verified" })),
    markPending: () => record("mark"),
    clearPending: () => record("clear"),
    prune: () => record("prune"),
    rollbackTarget: () => Effect.succeed("next"),
    status: () => status,
    check: () => record("check").pipe(Effect.as(status)),
    setSchedule: () => record("schedule"),
    markAutomatic: () => record("markAutomatic"),
    scheduling: () => ({
      schedule: status.schedule,
      lastCheckAt: null,
      lastAutomatic: null,
      offered: false,
    }),
  };
  const host = SupervisorHost.of({
    supervisor,
    updater,
    prepared,
    installed: () => true,
    readyTimeoutSeconds: 20,
    audit: (_, entry) => {
      reports.push(entry);
      onAudit();
    },
    log: () => undefined,
    logPruneFailure: () => undefined,
  });
  const open = (changes: Partial<typeof host.updater> = {}) => {
    const layer = Layer.succeed(SupervisorHost, {
      ...host,
      updater: { ...updater, ...changes },
    });
    return makeSupervisorUpdates().pipe(Effect.provide(layer));
  };
  return { open, steps, supervisor, prepared, reports, status };
}

it.effect("refuses a busy reservation before starting an installer", () =>
  Effect.gen(function* () {
    const { open, supervisor, steps } = harness();
    supervisor.reserve = () => ({
      ok: false,
      error: { kind: "busy", message: "busy" },
    });
    const updates = yield* open();
    expect(yield* updates.change("install")).toEqual({
      ok: false,
      error: { kind: "busy", message: "busy" },
    });
    expect(steps).toEqual([]);
  }),
);

it.effect(
  "discards a stale verification and releases the reservation on refusal",
  () =>
    Effect.gen(function* () {
      const { open, prepared, steps } = harness();
      prepared.set("next", { name: "next", root: "/old" });
      const updates = yield* open({
        resolve: () => new UpdateRefusal({ message: "signature refused" }),
      });
      const failure = yield* Effect.flip(updates.restart("next"));
      expect(failure.message).toContain("signature refused");
      expect(prepared.size).toBe(0);
      expect(steps).toEqual(["reserve", "release"]);
    }),
);

it.effect(
  "clears pending if the old server still serves, but retains it through shutdown",
  () =>
    Effect.gen(function* () {
      const { open, supervisor, steps } = harness();
      supervisor.handover = async () => ({
        ok: false,
        error: { kind: "not-ready", message: "failed" },
      });
      const updates = yield* open();
      expect(yield* updates.change("rollback")).toEqual({
        ok: false,
        error: { kind: "not-ready", message: "failed" },
      });
      expect(steps.splice(0)).toEqual([
        "reserve",
        "resolve",
        "mark",
        "clear",
        "release",
      ]);
      supervisor.handover = async () => ({
        ok: false,
        error: { kind: "busy", message: "stopping" },
      });
      const failure = yield* Effect.flip(updates.restart("next"));
      expect(failure.message).toContain("when the container next starts");
      expect(steps).toEqual(["reserve", "resolve", "mark", "release"]);
    }),
);

it.effect(
  "sends one final event, refuses duplicate installs and stops reporting progress",
  () =>
    Effect.gen(function* () {
      const { open, steps } = harness();
      const gate = yield* Deferred.make<string>();
      const clock = requestClock();
      const updates = yield* open({
        install: () =>
          Effect.andThen(Effect.sync(clock.dispatched), Deferred.await(gate)),
      });
      const messages: SupervisorMessage[] = [];
      const reply = (message: SupervisorMessage) => void messages.push(message);
      const running = yield* clock.fork(
        updates.answer(reply, 1, { kind: "install" }),
      );
      yield* updates.answer(reply, 2, { kind: "install" });
      yield* clock.advance(2000);
      yield* Deferred.succeed(gate, "next");
      yield* Fiber.join(running);
      yield* clock.advance(5000);
      expect(steps).toEqual([
        "reserve",
        "resolve",
        "mark",
        "handover",
        "prune",
        "release",
      ]);
      expect(messages).toMatchObject([
        { kind: "update-event", id: 1, event: { kind: "started" } },
        { kind: "update-answer", id: 2, answer: { ok: false } },
        {
          kind: "update-event",
          id: 1,
          event: { kind: "progress", seconds: 2, phase: "preparing" },
        },
        { kind: "update-event", id: 1, event: { kind: "done", ok: true } },
      ]);
    }),
);

it.effect(
  "closing the schedule cancels future checks without waiting on an admitted install",
  () =>
    Effect.gen(function* () {
      const recorded = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<string, UpdateRefusal>();
      const { open, steps, reports, status } = harness(() =>
        Deferred.doneUnsafe(recorded, Effect.void),
      );
      const now = yield* DateTime.now;
      const schedule = {
        mode: "install",
        hour: DateTime.toDateUtc(now).getHours(),
      } as const;
      let lastCheckAt: string | null = null;
      const updates = yield* open({
        check: () =>
          Effect.sync(() => {
            steps.push("check");
            lastCheckAt = DateTime.formatIso(now);
            return status;
          }),
        scheduling: () => ({
          schedule,
          lastCheckAt,
          lastAutomatic: null,
          offered: true,
        }),
        install: () => Deferred.await(gate),
      });
      const clock = requestClock();
      yield* Effect.scoped(
        updates.watch().pipe(
          Effect.tap(() => Effect.sync(clock.dispatched)),
          Effect.andThen(clock.advance(60_000)),
        ),
      );
      expect(steps).toEqual(["check", "markAutomatic", "reserve"]);
      yield* Deferred.fail(gate, new UpdateRefusal({ message: "unavailable" }));
      yield* Deferred.await(recorded);
      yield* clock.advance(600_000);
      expect(steps).toEqual(["check", "markAutomatic", "reserve", "release"]);
      expect(reports).toEqual([
        {
          action: "update.install_failed",
          release: "built-in",
          message: "unavailable",
        },
      ]);
    }),
);

it.effect(
  "enforces the shared check limit across workers before contacting the installer",
  () =>
    Effect.gen(function* () {
      const { open, steps } = harness();
      const clock = requestClock();
      const updates = yield* open();
      const messages: SupervisorMessage[] = [];
      const check = (id: number) =>
        updates.answer((reply) => void messages.push(reply), id, {
          kind: "check",
        });
      yield* check(1);
      yield* check(2);
      yield* check(3);
      yield* check(4);
      expect(steps).toEqual(["check", "check", "check"]);
      expect(messages.at(-1)).toMatchObject({
        kind: "update-answer",
        id: 4,
        answer: { ok: false },
      });
      clock.dispatched();
      yield* clock.advance(60_000);
      yield* check(5);
      expect(messages.at(-1)).toMatchObject({
        kind: "update-answer",
        id: 5,
        answer: { ok: true },
      });
    }),
);
