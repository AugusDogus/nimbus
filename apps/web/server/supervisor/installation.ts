/**
 * Holds the installation lock for the supervisor (see InstallationLock), as the servers' user:
 * the config root and its lock and leases are theirs, and the supervisor, root when the users
 * are split, opens nothing in it. Takes the lock, waits until no server of an earlier start
 * holds a lease, writes `{"held":true}` on standard output, and then holds the lock until its
 * standard input closes, which it does when the supervisor exits. Failing, it says why on
 * standard error and exits 1.
 */
import { mkdir } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { ServerFailure } from "../contracts/server";
import { InstallationLock } from "../installation-lock";
import { getConfigRoot } from "../storage-paths";

const configRoot = getConfigRoot();
const log = (line: string) => console.warn(`[supervisor] ${line}`);
const ready = () => {
  console.info(JSON.stringify({ held: true }));
  // A container stop signals the supervisor, which drains, exits and so closes this input.
  process.on("SIGTERM", () => undefined);
  process.on("SIGINT", () => undefined);
};

const hold = Effect.fn("Supervisor.holdInstallation")(function* () {
  yield* Effect.tryPromise({
    try: () => mkdir(configRoot, { recursive: true }),
    catch: (cause) =>
      new ServerFailure({
        message: `Nimbus could not create the installation folder ${configRoot}. Check that the server user can write there.`,
        cause,
      }),
  });
  yield* InstallationLock.hold(configRoot);
  yield* InstallationLock.awaitLeasesEffect(configRoot, { log }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerFailure({
          message: `Nimbus did not start: ${cause.message}`,
          cause,
        }),
    ),
  );
  ready();
  // Nothing is ever sent. The end of the stream releases the lock.
  yield* Effect.tryPromise({
    try: () => new Response(Bun.stdin.stream()).arrayBuffer(),
    catch: (cause) =>
      new ServerFailure({
        message:
          "The installation helper lost its connection to the supervisor.",
        cause,
      }),
  });
}, Effect.scoped);

const result = await Effect.runPromise(hold().pipe(Effect.result));
if (Result.isFailure(result)) {
  console.error(result.failure.message);
  process.exit(1);
}
process.exit(0);
