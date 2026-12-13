import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { getDataRoot } from "@nimbus/api/data-root";
import { client } from "@/server/db";
import { DatabaseFiles } from "@/server/db/database-files";
import { Readiness } from "@/server/health";
import { getConfigRoot } from "@/server/storage-paths";

const readiness = Readiness.cachedEffect(
  () => ({
    query: async () => DatabaseFiles.probeWrite(client),
    dataRoot: getDataRoot(),
    configRoot: getConfigRoot(),
    timeoutMs: 2000,
  }),
  5000,
);
const reported = Ref.makeUnsafe("");

export const probe = Effect.fn("Health.probe")(function* () {
  const result = yield* readiness;
  const summary = result.failures
    .map((failure) => `${failure.check}: ${failure.reason}`)
    .join("; ");
  const previous = yield* Ref.getAndSet(reported, summary);
  if (summary !== previous) {
    if (summary)
      yield* Console.error(
        `Nimbus readiness check failed (${summary}). Requests depending on these will fail until fixed; files and the database are not modified by this check. Verify the volume mounts and permissions.`,
      );
    else if (previous) yield* Console.info("Nimbus readiness check recovered.");
  }
  return result.ready;
});

export function GET() {
  return Effect.runPromise(
    Effect.map(probe(), (ready) =>
      Response.json(
        { status: ready ? "ready" : "unavailable" },
        {
          status: ready ? 200 : 503,
          headers: { "Cache-Control": "no-store" },
        },
      ),
    ),
  );
}
