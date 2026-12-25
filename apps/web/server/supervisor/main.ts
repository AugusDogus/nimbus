/**
 * The container's main process: runs Nimbus through the supervisor (supervisor.ts) so it can be
 * restarted or updated without closing its port. `bun server/supervisor/main.ts` from apps/web.
 *
 * Control: the Unix socket at NIMBUS_SUPERVISOR_SOCKET (see settings.ts), in a directory only
 * this user may enter, answers `GET /status`, `POST /handover[?release=<name>]`, and for updates
 * (docs/updates.md) `GET /update`, `POST /update/check`, `POST /update/install` and
 * `POST /update/rollback`; handovers, installs and rollbacks are streamed (HandoverStream).
 * Nothing listens on the network for it; `bun server/supervisor/control.ts` talks to it. SIGHUP hands
 * over to a fresh server of the same release. SIGTERM and SIGINT drain every server within
 * NIMBUS_STOP_SECONDS and exit, as a container stop needs.
 */
import { existsSync, readFileSync } from "node:fs";
import { chmod, readFile, rm } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { ServerRun } from "@nimbus/api/server-run";
import { ControlSocket } from "./control-socket";
import { HandoverStream } from "./handover-stream";
import { BuildInfo } from "../updates/build-info";
import { TrustRoot } from "../updates/trust-root";
import { UpdateSource } from "../updates/update-source";
import { makeUpdater } from "../updates/updater";
import { makeInstaller } from "../implementation/supervisor-installer";
import {
  SupervisorHost,
  outcome,
} from "../implementation/supervisor-handovers";
import { makeSupervisorUpdates } from "../implementation/supervisor-updates";
import { installerLayer } from "./installer-process";
import { UpdateStore } from "../updates/update-store";
import { Credentials, type Ids } from "./credentials";
import { ReleaseDirectory } from "./release-directory";
import {
  PROTOCOL_VERSION,
  Protocol,
  RELEASE_REFUSED_EXIT,
  WorkerEnv,
  type SupervisorMessage,
} from "./protocol";
import { parseSettings } from "./settings";
import { TestSeams } from "./test-seams";
import { Users } from "./users";
import {
  createSupervisor,
  type HandoverReport,
  type Release,
  type SpawnWorker,
} from "./supervisor";
import type { StreamError } from "./handover-stream";

const log = (line: string) => console.info(`[supervisor] ${line}`);

const settings = parseSettings(process.env);
if (!settings.ok) {
  for (const message of settings.messages)
    console.error(`Nimbus did not start: ${message}`);
  process.exit(1);
}
const { socketPath } = settings.value;
const readyTimeoutSeconds = settings.value.readyTimeoutMs / 1000;

// Without it, a connection still queued on the old server's listener when that closes is reset.
const migrate = await readFile(
  "/proc/sys/net/ipv4/tcp_migrate_req",
  "utf8",
).catch(() => null);
if (migrate?.trim() === "0")
  log(
    "net.ipv4.tcp_migrate_req is 0 here, so during a restart without downtime a connection that arrives just as the old server leaves the port can be reset; browsers and players usually retry, but a rare request may fail. Set it to 1 for this container (docker run --sysctl net.ipv4.tcp_migrate_req=1, or sysctls in Compose) so such connections go to the new server.",
  );

const startedRun = ServerRun.fromEnvironment({});
if (!startedRun.ok) throw new Error(startedRun.error.message);
const run = startedRun.run;

/** The release the supervisor was built with: this checkout or image. */
const builtIn: Release = {
  name: "built-in",
  root: path.resolve(import.meta.dir, "../../../.."),
};

// A fixed working folder the image owns, whatever the one it was started in: Bun reads a
// bunfig.toml from there.
process.chdir(path.join(builtIn.root, "apps/web"));

/** What tests inject from a source checkout; see TestSeams. */
const seams = TestSeams.fromEnvironment(process.env, builtIn.root);
if (seams.refused) log(seams.refused);
/** Who runs what, decided once (Users). */
const users = Users.fromEnvironment(process.env, {
  euid: process.geteuid?.() ?? -1,
  oneUserUpdates: seams.oneUserUpdates,
});
if (users.kind === "refused") {
  console.error(users.message);
  process.exit(1);
}
if (users.updatesOff) log(users.updatesOff);
/** The servers' ids when they have their own, which every server is checked to run as. */
const serverIds: Ids | null = users.kind === "split" ? users.server : null;
const updateIds: Ids | null = users.kind === "split" ? users.update : null;
const asServer = (command: string[]) =>
  serverIds ? Users.dropTo(serverIds, command) : command;
const self = process.getuid?.() ?? -1;
/**
 * Installed releases (see docs/updates.md, The update store): only root writes them, only signed
 * ones, each copied and checked by root before it is published, and checked again before every
 * start.
 */
const store = UpdateStore.at(seams.storeDir ?? UpdateStore.image);
const releases = store.releases;
const storeChecked = await UpdateStore.check(store, {
  owner: users.kind === "split" ? 0 : self,
  update: updateIds?.uid ?? self,
});
if (!storeChecked.ok && !users.updatesOff) log(storeChecked.message);
/** Installed releases verified for the handover under way, by name. */
const prepared = new Map<string, Release>();
/** What the first server starts from: an installed release, or the built-in one. */
let startWith: Release = builtIn;

function release(
  name: string | null,
): { ok: true; release: Release } | { ok: false; reason: string } {
  if (name === null) return { ok: true, release: startWith };
  if (name === builtIn.name) {
    const checked = ReleaseDirectory.check(builtIn.root);
    return checked.ok ? { ok: true, release: builtIn } : checked;
  }
  const signed = prepared.get(name);
  if (signed) return { ok: true, release: signed };
  if (existsSync(path.join(releases, name)))
    return {
      ok: false,
      reason: `${name} is an installed release that has not been verified for this start`,
    };
  // Only tests in a source checkout start a release that is not installed.
  if (!seams.releasesDir)
    return { ok: false, reason: `there is no installed release ${name}` };
  return ReleaseDirectory.resolve(seams.releasesDir, name);
}

/** How to send each running server a message, by pid: for the audit of automatic updates. */
const workers = new Map<number, (message: SupervisorMessage) => void>();

/** Whether `release` is an installed one, which is verified again before every start. */
const installed = (release: Release) =>
  path.dirname(release.root) === path.resolve(releases);

/**
 * Start a server of `request.release`. An installed release is verified first, every time: a
 * first start, a handover, a restart after a crash or SIGHUP. With users of their own, the
 * server runs as PUID:PGID with nothing more, and is checked to: one that is not is stopped at
 * its first message, before the supervisor acts on anything it says.
 */
const spawn: SpawnWorker = (request, onMessage) => {
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let stopped: NodeJS.Signals | null = null;
  const early: Parameters<ReturnType<SpawnWorker>["send"]>[0][] = [];
  /** The pid once the process exists; null when it never starts. */
  const launchedPid = Promise.withResolvers<number | null>();
  const exited = (async (): Promise<number | null> => {
    const previousAssets = await Effect.runPromise(verifyLaunch(request));
    if (!previousAssets) {
      launchedPid.resolve(null);
      return RELEASE_REFUSED_EXIT;
    }
    if (stopped) {
      launchedPid.resolve(null);
      return null;
    }
    let checked = serverIds === null;
    const started = Bun.spawn(asServer([process.execPath, "server/start.ts"]), {
      cwd: path.join(request.release.root, "apps/web"),
      // Their environment, explicitly: the supervisor's, with a home of their own as before.
      env: {
        ...process.env,
        HOME: "/tmp",
        [WorkerEnv.protocol]: String(PROTOCOL_VERSION),
        [WorkerEnv.release]: request.release.name,
        [WorkerEnv.predecessor]: request.predecessor ? "1" : "0",
        [WorkerEnv.previousAssets]: previousAssets.join(":"),
        [WorkerEnv.supervisorPid]: String(process.pid),
        [ServerRun.env.id]: run.id,
        [ServerRun.env.startedAt]: String(run.startedAt),
        [ServerRun.env.process]: request.processId,
      },
      stdio: ["ignore", "inherit", "inherit"],
      ipc(value) {
        if (!checked) {
          const wrong = serverIds
            ? Credentials.dropped(
                Credentials.parse(
                  readFileSync(`/proc/${started.pid}/status`, "utf8"),
                ),
                serverIds,
              )
            : null;
          if (wrong) {
            log(
              `stopped ${request.release.name} (pid ${started.pid}) without acting on it: ${wrong}, not ${serverIds?.uid}:${serverIds?.gid} with nothing more`,
            );
            started.kill("SIGKILL");
            return;
          }
          checked = true;
        }
        const message = Protocol.parseWorkerMessage(value);
        // Update requests are answered here, by the updater; the rest is the supervisor's.
        if (message?.kind === "update-request")
          void Effect.runPromise(
            updates.answer(
              (reply) => {
                if (started.exitCode === null && started.signalCode === null)
                  started.send(reply);
              },
              message.id,
              message.request,
            ),
          );
        else if (message) onMessage(message);
        else
          log(
            `ignored a message from ${request.release.name} (pid ${started.pid}) it does not understand; the release and the supervisor may not match`,
          );
      },
    });
    child = started;
    launchedPid.resolve(started.pid);
    workers.set(started.pid, (reply) => {
      if (started.exitCode === null && started.signalCode === null)
        started.send(reply);
    });
    void started.exited.then(() => workers.delete(started.pid));
    for (const message of early.splice(0)) started.send(message);
    return started.exited;
  })();
  return {
    get pid() {
      return child?.pid ?? 0;
    },
    send(message) {
      // A worker that already exited has nobody to tell.
      if (!child) early.push(message);
      else if (child.exitCode === null && child.signalCode === null)
        child.send(message);
    },
    kill(signal) {
      if (child) child.kill(signal);
      else stopped = signal;
    },
    exited,
    started: launchedPid.promise,
  };
};

const supervisor = createSupervisor({
  run,
  spawn,
  settings: settings.value,
  release,
  distOf: (of) => path.join(of.root, "apps/web/dist"),
  builtIn,
  log,
  // What runs is recorded when it takes over, also when no request waits for it.
  onActive: (release) => void Effect.runPromise(activated(release)),
});

/**
 * Servers it runs share their port with `reusePort`, which the kernel would also allow another
 * Nimbus of this user to join, such as a second container on the host network: two independent
 * servers on one database. So the port must be free before the first server starts: a plain
 * listen, which any socket already on it refuses.
 */
function portInUse(): string | null {
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port <= 0 || port > 65535)
    return `PORT must be a port from 1 to 65535 under the supervisor, which keeps one port across restarts; got ${process.env.PORT}.`;
  try {
    const probe = Bun.listen({
      hostname: "0.0.0.0",
      port,
      socket: { data: () => undefined },
    });
    probe.stop(true);
    return null;
  } catch (error) {
    return `Something already listens on port ${port} (${error instanceof Error ? error.message : String(error)}), possibly another Nimbus. Two servers on one port would serve the same data side by side, so this one did not start. Stop the other one or choose another PORT.`;
  }
}

// One supervisor per installation, for its whole life (see InstallationLock), held by a helper
// running as the servers' user, whose config root it is (installation.ts).
const installation = Bun.spawn(
  asServer([process.execPath, "server/supervisor/installation.ts"]),
  {
    cwd: path.join(builtIn.root, "apps/web"),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  },
);
{
  const reader = installation.stdout.getReader();
  let said = "";
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    said += new TextDecoder().decode(read.value);
    if (said.includes('{"held":true}')) break;
  }
  reader.releaseLock();
  if (!said.includes('{"held":true}')) {
    console.error(
      `Nimbus did not start: it could not hold its installation (the helper exited with ${await installation.exited}; its reason is above).`,
    );
    process.exit(1);
  }
}

const refused = portInUse();
if (refused) {
  console.error(`Nimbus did not start: ${refused}`);
  process.exit(1);
}
const socket = await ControlSocket.prepare(socketPath);
if (!socket.ok) {
  console.error(`Nimbus did not start: ${socket.error.message}`);
  process.exit(1);
}

const build = await BuildInfo.read(path.join(builtIn.root, "apps/web"));
if (!build.ok) log(build.error.message);
const source = UpdateSource.fromEnvironment(
  process.env.NIMBUS_UPDATE_SOURCE,
  build.ok ? build.value : null,
);
if (!source.ok) log(`updates are off: ${source.message}`);

const configure = Effect.fn("Supervisor.configure")(function* () {
  const { runInstaller, fetchManifest } = yield* makeInstaller();
  const updater = yield* makeUpdater({
    releases,
    storeOwner: users.kind === "split" ? 0 : self,
    // A store whose layout was refused gives nothing: the built-in release runs alone.
    untrusted: storeChecked.ok ? null : storeChecked.message,
    disabled:
      users.updatesOff ?? (storeChecked.ok ? null : storeChecked.message),
    builtIn: { root: builtIn.root, build: build.ok ? build.value : null },
    source: source.ok
      ? source.value
      : { kind: "off", reason: `Updates are off: ${source.message}` },
    trust: yield* Effect.promise(() =>
      TrustRoot.load(builtIn.root, seams.keysFile),
    ),
    supervisorProtocol: PROTOCOL_VERSION,
    runInstaller,
    fetchManifest,
    log,
  });

  // Record the image's own build before anything serves.
  yield* updater.recordFloor().pipe(
    Effect.catchTags({
      UpdateRefusal: ({ message }) => Effect.sync(() => log(message)),
    }),
  );
  const chosen = yield* updater.startRelease();
  if (chosen) {
    startWith = chosen;
    prepared.set(chosen.name, chosen);
  }
  const host = Layer.succeed(SupervisorHost, {
    supervisor,
    updater,
    prepared,
    readyTimeoutSeconds,
    log,
    logPruneFailure: (name, cause) =>
      log(
        `could not prune old releases after installing ${name}: ${String(cause)}`,
      ),
    installed: (name) => existsSync(path.join(releases, name)),
    audit: (pid, entry) => workers.get(pid)?.({ kind: "update-audit", entry }),
  });
  const updates = yield* makeSupervisorUpdates().pipe(Effect.provide(host));
  return { updater, updates };
});
const { updater, updates } = await Effect.runPromise(
  configure().pipe(
    Effect.provide(
      installerLayer({
        builtInRoot: builtIn.root,
        staging: store.staging,
        releases,
        owner: updateIds?.uid ?? self,
        keysFile: seams.keysFile,
        updateIds,
        log,
      }),
    ),
  ),
);

/** Record activations even for restarts that no request is waiting for. */
const activated = Effect.fn("Supervisor.activated")(function* (
  release: Release,
) {
  if (release.name !== builtIn.name && !prepared.has(release.name)) return;
  yield* updater.ran(release.name === builtIn.name ? null : release.name).pipe(
    Effect.catchTags({
      UpdateRefusal: ({ message }) => Effect.sync(() => log(message)),
    }),
  );
});

/** An installed worker and each old build it serves must still match their signatures. */
const verifyLaunch = Effect.fn("Supervisor.verifyLaunch")(function* (
  request: Parameters<SpawnWorker>[0],
) {
  if (installed(request.release)) {
    const checking = performance.now();
    const verified = yield* Effect.result(
      updater.resolve(request.release.name),
    );
    if (
      Result.isFailure(verified) ||
      verified.success.root !== request.release.root
    ) {
      log(
        `did not start ${request.release.name}: ${Result.isFailure(verified) ? verified.failure.message : "it is not where it was verified"}`,
      );
      return null;
    }
    log(
      `verified ${request.release.name} in ${Math.round(performance.now() - checking)} ms before starting it`,
    );
  }
  const previousAssets: string[] = [];
  for (const dist of request.previousAssets) {
    const root = path.resolve(dist, "../../..");
    if (path.dirname(root) === path.resolve(releases)) {
      const earlier = yield* Effect.result(
        updater.resolve(path.basename(root)),
      );
      if (Result.isFailure(earlier) || earlier.success.root !== root) {
        log(
          `not serving the assets of ${path.basename(root)} beside ${request.release.name}: ${Result.isFailure(earlier) ? earlier.failure.message : "it is not where it was verified"}`,
        );
        continue;
      }
    }
    previousAssets.push(dist);
  }
  return previousAssets;
});

const started = await supervisor.start();
if (!started.ok) {
  console.error(started.error.message);
  process.exit(1);
}

/**
 * Every control answer closes its connection, so none is left idle for a client to send its
 * next request on just as the server closes it (see ControlClient).
 */
const closing = { Connection: "close" };

// @ts-expect-error Bun honours idleTimeout on a Unix socket, but its types leave it out there.
const control = Bun.serve({
  unix: socketPath,
  // Bun's longest: a check says nothing until the update source answered, or an install ended.
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/status")
      return Response.json(
        {
          ...supervisor.status(),
          readyTimeoutSeconds,
        },
        { headers: closing },
      );
    if (request.method === "POST" && url.pathname === "/handover") {
      // Streamed, a line every few seconds: a handover lasts as long as the new server's
      // startup, and Bun resets a Unix socket connection idle for 10 seconds.
      const release = url.searchParams.get("release");
      return streamed(
        release,
        Effect.runPromise(updates.restart(release).pipe(outcome)),
      );
    }
    if (request.method === "GET" && url.pathname === "/update")
      return Response.json(updater.status(), { headers: closing });
    if (request.method === "POST" && url.pathname === "/update/check") {
      const checked = await Effect.runPromise(Effect.result(updater.check()));
      return Response.json(
        Result.isSuccess(checked)
          ? checked.success
          : { error: checked.failure.message },
        { status: Result.isSuccess(checked) ? 200 : 503, headers: closing },
      );
    }
    if (request.method === "POST" && url.pathname === "/update/install")
      return streamed(null, Effect.runPromise(updates.change("install")));
    if (request.method === "POST" && url.pathname === "/update/rollback")
      return streamed(null, Effect.runPromise(updates.change("rollback")));
    return new Response(
      "Use GET /status, POST /handover[?release=<name>], GET /update, or POST /update/check, /update/install or /update/rollback.\n",
      { status: 404, headers: closing },
    );
  },
});
await chmod(socketPath, 0o600);

function streamed(
  release: string | null,
  outcome: Promise<
    { ok: true; value: HandoverReport } | { ok: false; error: StreamError }
  >,
) {
  return HandoverStream.respond(release, outcome, {
    status: () => supervisor.status(),
    readyTimeoutSeconds,
  });
}

log(`serving; control socket ${socketPath}`);
process.on("SIGHUP", () => {
  void Effect.runPromise(
    updates.restart(null).pipe(
      Effect.catchTags({
        HandoverRefusal: ({ message }) =>
          Effect.sync(() => log(`SIGHUP restart refused: ${message}`)),
      }),
    ),
  );
});

const stopRequested = Effect.callback<string>((resume) => {
  const stop = (signal: string) => resume(Effect.succeed(signal));
  const terminate = () => stop("SIGTERM");
  const interrupt = () => stop("SIGINT");
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  // Without its helper the installation is no longer held: another supervisor could start on it.
  void installation.exited.then((code) => {
    log(
      `the helper holding the installation exited (code ${code}), so this supervisor stops rather than run without holding it; the container restarts it`,
    );
    stop("lost installation lock");
  });
  return Effect.sync(() => {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
  });
});

const serve = Effect.fn("Supervisor.serve")(function* () {
  yield* updates.watch();
  const signal = yield* stopRequested;
  log(`${signal}: draining every server, then exiting`);
  yield* Effect.promise(() => supervisor.stop());
  yield* Effect.promise(() => control.stop(true));
  yield* Effect.promise(() => rm(socketPath, { force: true }));
}, Effect.scoped);

try {
  await Effect.runPromise(serve());
  process.exit(0);
} catch (error) {
  console.error("The supervisor could not stop cleanly.", error);
  process.exit(1);
}
