import { createEventQueue } from "./event-queue";
import { z } from "zod";
import {
  permissionSchema,
  shareModeSchema,
  subjectSchema,
  type DriveUser,
} from "./drive-store";

/** How many other items a link opens besides the one whose history records it. */
const linkOthers = z.number().int().positive().optional();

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
   * from, recorded a link's mode only when it was changed. `others` counts the other items one
   * link opens besides this one; absent for a link to this item alone.
   */
  z.object({
    action: z.literal("link_created"),
    mode: shareModeSchema.nullable(),
    others: linkOthers,
  }),
  z.object({
    action: z.literal("link_updated"),
    mode: shareModeSchema,
    others: linkOthers,
  }),
  z.object({
    action: z.literal("link_removed"),
    mode: shareModeSchema.nullable(),
    others: linkOthers,
  }),
  /** This item was taken out of a link that still opens, or opened, other items. */
  z.object({
    action: z.literal("link_item_removed"),
    mode: shareModeSchema,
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

const maxQueued = 100_000;
const queue = createEventQueue<RecordedActivity>(
  "file activity",
  maxQueued,
  500,
);

/**
 * Queue an event for the item now at `path`. Never waits for storage and never throws, so an
 * upload of thousands of files costs no database commit per file: the queue is written in
 * batches a moment later, or first thing in a transaction that moves records (see `take`).
 */
function record(path: string, actor: ActivityActor, activity: FileActivity) {
  if (!path) return;
  if (!queue.append({ path, actor, activity, at: Date.now() }))
    console.error(
      `Nimbus file activity queue is full (${maxQueued} events). Dropping "${activity.action}" for one item; its history will miss this change. Check that the database is writable; queued events are kept.`,
    );
}

export const flushActivityEffect = queue.flushEffect;
export const flushActivity = queue.flush;
export const setActivitySink = queue.install;
export const resetActivityForTest = queue.reset;
export const FileActivityQueue = {
  record,
  take: queue.take,
  giveBack: queue.giveBack,
} as const;
