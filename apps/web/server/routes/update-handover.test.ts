import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  flushAudit,
  resetAuditForTest,
  setAuditSink,
  type AuditEvent,
} from "@nimbus/api/audit";
import { HandoverStream } from "../supervisor/handover-stream";
import type { WorkerMessage } from "../supervisor/protocol";
import { Supervision } from "../supervisor/supervision";
import { UpdateRequests } from "../updates/update-requests";
import { UpdateHandover } from "./update-handover";

const audited: AuditEvent[] = [];
beforeEach(() => {
  audited.length = 0;
  resetAuditForTest();
  setAuditSink(async (events) => void audited.push(...events));
});
afterEach(() => resetAuditForTest());

const report = {
  from: "old",
  to: "next",
  readyMs: 120,
  draining: null,
  fullRestart: null,
};

/** An install under way, and the supervisor's side of its channel. */
function installing() {
  const sent: WorkerMessage[] = [];
  const updates = Supervision.updateChannel(
    (message) => void sent.push(message),
  );
  const response = UpdateHandover.respond(updates.channel, "install", {
    type: "user",
    id: "admin",
    label: "Admin",
  });
  const [request] = sent;
  if (request?.kind !== "update-request")
    throw new Error("the install was not asked for");
  return { updates, response, id: request.id };
}

test("an install goes on and is recorded once when the administrator leaves the page", async () => {
  const { updates, response, id } = installing();
  updates.event(id, {
    kind: "started",
    release: null,
    readyTimeoutSeconds: 300,
  });
  const reader = response.body?.getReader();
  expect((await reader?.read())?.done).toBe(false);
  await reader?.cancel();

  updates.event(id, {
    kind: "progress",
    seconds: 2,
    phase: "preparing",
    starting: null,
  });
  // A server that drains waits for the outcome, so it is recorded before it exits.
  let settled = false;
  const recorded = UpdateRequests.settled().then(() => {
    settled = true;
  });
  await Bun.sleep(1);
  expect(settled).toBe(false);
  updates.event(id, { kind: "done", ok: true, report });
  await recorded;
  await flushAudit();
  expect(audited.map(({ action, target }) => [action, target?.id])).toEqual([
    ["update.installed", "next"],
  ]);
});

test("an install refused because another runs is reported but not recorded as failed", async () => {
  const { updates, response, id } = installing();
  const message = "An update is already under way.";
  updates.answered(id, { ok: false, message });
  expect(await HandoverStream.read(response)).toEqual({
    kind: "done",
    ok: false,
    error: { kind: "busy", message },
  });
  await flushAudit();
  expect(audited).toEqual([]);
});
