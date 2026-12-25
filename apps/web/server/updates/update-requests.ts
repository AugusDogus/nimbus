import type { UpdateChannel } from "../supervisor/supervision";

/**
 * The server's way to its supervisor's updater, for the administration page: set at startup when
 * the server runs under the supervisor (start.ts), absent when it runs on its own, as in
 * development or the browser tests, which stub the page's requests instead.
 */
let channel: UpdateChannel | null = null;

/** Installs and rollbacks asked for here whose outcome is not in the audit log yet. */
const recording = new Set<Promise<void>>();

export const UpdateRequests = {
  connect(supervisor: UpdateChannel) {
    channel = supervisor;
  },

  channel: () => channel,

  /** Keep `outcome`, which settles once an install or rollback is recorded, for `settled`. */
  record(outcome: Promise<void>) {
    recording.add(outcome);
    void outcome.then(() => recording.delete(outcome));
  },

  /** Settles once every install and rollback under way is recorded. */
  settled: async () => {
    await Promise.all(recording);
  },

  /** Why there is nothing to ask, when the server runs without its supervisor. */
  standalone:
    "Nimbus runs without its supervisor here (as with bun run dev), so it cannot update itself. Run it in its container, or under bun server/supervisor/main.ts.",
} as const;
