import { z } from "zod";
import {
  permissionSchema,
  shareModeSchema,
  subjectSchema,
  type DriveUser,
} from "./drive-store";

/**
 * What happened to one file or folder, for the history its preview shows. Unlike the security
 * audit trail, events are kept with the item (see the server's FileActivityStore): they follow
 * it through renames, moves and trash, and end with it.
 *
 * Paths in `moved` and `copied` are folders, which the reader may not be allowed to see; whoever
 * shows them checks that first.
 */
export const fileActivitySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("uploaded") }),
  /** An upload replaced the content. */
  z.object({ action: z.literal("replaced") }),
  z.object({ action: z.literal("edited") }),
  z.object({ action: z.literal("renamed"), from: z.string() }),
  z.object({ action: z.literal("moved"), from: z.string(), to: z.string() }),
  z.object({ action: z.literal("copied"), from: z.string() }),
  z.object({ action: z.literal("trashed") }),
  z.object({ action: z.literal("restored") }),
  z.object({ action: z.literal("version_restored") }),
  z.object({
    action: z.literal("access_added"),
    subject: subjectSchema,
    permission: permissionSchema,
  }),
  z.object({
    action: z.literal("access_removed"),
    subject: subjectSchema,
    permission: permissionSchema,
  }),
  /**
   * `mode` is null where it is not known: the older audit log, which earlier history is read
   * from, recorded a link's mode only when it was changed.
   */
  z.object({
    action: z.literal("link_created"),
    mode: shareModeSchema.nullable(),
  }),
  z.object({ action: z.literal("link_updated"), mode: shareModeSchema }),
  z.object({
    action: z.literal("link_removed"),
    mode: shareModeSchema.nullable(),
  }),
]);
export type FileActivity = z.infer<typeof fileActivitySchema>;

/** Who acted: an account, or someone without one, through an upload link. */
export type ActivityActor =
  | { type: "user"; id: string; name: string }
  | { type: "link" };

export const ActivityActor = {
  of: (user: Pick<DriveUser, "id" | "name" | "email">): ActivityActor => ({
    type: "user",
    id: user.id,
    // Accounts without a display name show their email address everywhere else too.
    name: user.name.trim() || user.email,
  }),
  link: { type: "link" } satisfies ActivityActor,
} as const;

export type RecordedActivity = {
  /** Where the item is once the change is done: its new path, or its place in trash. */
  path: string;
  actor: ActivityActor;
  activity: FileActivity;
  at: number;
};

/** Writes a batch. Installed by the server; until then events wait in memory. */
export type ActivitySink = (events: RecordedActivity[]) => Promise<void>;

type ActivityState = {
  sink: ActivitySink | null;
  queue: RecordedActivity[];
  timer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
};

const state: ActivityState = {
  sink: null,
  queue: [],
  timer: null,
  flushing: null,
};

const flushDelayMs = 250;
const retryDelayMs = 5_000;
/** Events per write: one SQLite transaction each, short enough not to stall other requests. */
const maxBatch = 500;
const maxQueued = 100_000;

function schedule(delay = flushDelayMs) {
  if (state.timer || !state.sink) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushActivity();
  }, delay);
  state.timer.unref?.();
}

/**
 * Queue an event for the item now at `path`. Never waits for storage and never throws, so an
 * upload of thousands of files costs no database commit per file: the queue is written in
 * batches a moment later, or first thing in a transaction that moves records (see `take`).
 */
function record(path: string, actor: ActivityActor, activity: FileActivity) {
  if (!path) return;
  if (state.queue.length >= maxQueued) {
    console.error(
      `Nimbus file activity queue is full (${maxQueued} events). Dropping "${activity.action}" for one item; its history will miss this change. Check that the database is writable; queued events are kept.`,
    );
    return;
  }
  state.queue.push({ path, actor, activity, at: Date.now() });
  schedule();
}

/**
 * Take every queued event, for a transaction to write before it moves records by path. A
 * transaction that fails gives them back with `giveBack`.
 */
function take(): RecordedActivity[] {
  return state.queue.splice(0, state.queue.length);
}

function giveBack(events: readonly RecordedActivity[]) {
  if (!events.length) return;
  state.queue.unshift(...events);
  schedule();
}

/** Write every queued event now: before a history is read, at shutdown, and in tests. */
export async function flushActivity(): Promise<void> {
  if (state.flushing) await state.flushing;
  const sink = state.sink;
  if (!sink || state.queue.length === 0) return;
  const batch = state.queue.splice(0, maxBatch);
  let failed = false;
  state.flushing = sink(batch)
    .catch((error: unknown) => {
      failed = true;
      state.queue.unshift(...batch);
      console.error(
        `Nimbus could not write ${batch.length} file activity events. They stay queued and will be retried in ${retryDelayMs / 1000} seconds.`,
        error,
      );
    })
    .finally(() => {
      state.flushing = null;
    });
  await state.flushing;
  if (failed) schedule(retryDelayMs);
  else if (state.queue.length > 0) await flushActivity();
}

/** Install the persistent writer. Events recorded before installation are kept. */
export function setActivitySink(sink: ActivitySink | null) {
  state.sink = sink;
  if (sink && state.queue.length > 0) schedule();
}

/** Clear queued events and the installed sink. Tests only. */
export function resetActivityForTest() {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.queue.length = 0;
  state.sink = null;
}

export const FileActivityQueue = { record, take, giveBack } as const;
