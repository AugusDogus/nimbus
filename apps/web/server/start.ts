import * as Path from "node:path";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { flushAuditEffect, recordAudit, setAuditSink } from "@nimbus/api/audit";
import { getDataRoot } from "@nimbus/api/data-root";
import { check } from "@nimbus/api/drive-runtime";
import {
  flushActivityEffect,
  setActivitySink,
} from "@nimbus/api/file-activity";
import {
  setFileLockStore,
  setScopeAuthority,
} from "@nimbus/api/file-mutations";
import { Homes } from "@nimbus/api/homes";
import { PendingChanges } from "@nimbus/api/pending-changes";
import { ServerRun } from "@nimbus/api/server-run";
import { AppShell } from "./app-shell";
import { AuditRetention, createAuditSink } from "./audit-log";
import { backups, backupsToKeep } from "./backup";
import { TrustedProxies } from "./client-ip";
import { ServerFailure } from "./contracts/server";
import { DavLockStore } from "./dav-lock-store";
import { client, databasePath, db } from "./db";
import { DatabaseFiles } from "./db/database-files";
import { upgradeDatabaseEffect } from "./db/migrate-database";
import { MigrationGate } from "./db/migration-gate";
import { EventLoopStalls } from "./event-loop-stalls";
import { FileActivityStore } from "./file-activity-store";
import { fileWatcherLayer } from "./file-watcher";
import { GuessBudgets } from "./guess-budgets";
import * as ServerConfig from "./implementation/server-config";
import { serve, ServerHost } from "./implementation/server-lifecycle";
import { InstallationLock } from "./installation-lock";
import { watchLibraryCatalogsEffect } from "./libraries/library-runtime";
import { Transfers } from "./libraries/transfers";
import { mailConfig } from "./mail";
import { readMcpConfig } from "./mcp/config";
import { UploadClaims } from "./mcp/upload-claims";
import { MediaCache } from "./media-cache";
import { probe as readiness } from "./routes/health";
import { searchIndexedEffect } from "./search-bridge";
import { listen } from "./server-http";
import { cleanup, backfill, recover, reportRecovery } from "./server-jobs";
import { driveStore } from "./services";
import { getConfigRoot, requireDataRoot } from "./storage-paths";
import { NEEDS_FULL_RESTART_EXIT } from "./supervisor/protocol";
import { Supervision, type LifecycleMessage } from "./supervisor/supervision";
import { UpdateRequests } from "./updates/update-requests";

function connectServices(configRoot: string, supervision: Supervision) {
  // The config root holds the database and its backups, so it is as private as they are.
  DatabaseFiles.restrictDirectory(configRoot);
  DatabaseFiles.restrict(databasePath);
  setAuditSink(createAuditSink(db));
  setActivitySink(FileActivityStore.sink(db));
  // WebDAV locks outlive this process, so the next one an update starts honours them.
  setFileLockStore(DavLockStore.create(db));
  // Password guess budgets and spent codes outlive this process too, so a restart never resets them.
  GuessBudgets.keepIn(db);
  if (supervision.kind === "supervised") {
    // Every server the supervisor runs takes path scopes from it, so their changes never overlap.
    setScopeAuthority(supervision.scopes);
    // A transfer may be sent by another server than the one where its device or library changed.
    Transfers.relayTo((signal) =>
      supervision.send({ kind: "transfer-signal", signal }),
    );
    supervision.onTransferSignal(Transfers.apply);
  }
}

// With reusePort, requests reach the new server as soon as it listens.
const awaitReadiness = Effect.fn("Server.awaitReadiness")(function* () {
  let reported = false;
  const probe = Effect.fn("Server.probe")(function* () {
    const ok = yield* readiness();
    if (!ok && !reported) {
      reported = true;
      yield* Console.error(
        "Nimbus waits for its readiness check to pass before it listens; the server it replaces keeps serving meanwhile.",
      );
    }
    return ok;
  });
  yield* probe().pipe(
    Effect.repeat({
      until: (ready) => ready,
      schedule: Schedule.spaced("1 second"),
    }),
  );
});

const prepareDrive = Effect.fn("Server.prepareDrive")(function* (
  replacing: boolean,
  homesPath: string,
) {
  // A replacement settles only changes whose owner the supervisor reports as exited.
  if (!replacing) {
    const recovered = yield* EventLoopStalls.trackEffect(
      "crash recovery",
      PendingChanges.recoverEffect(driveStore, getDataRoot()),
    );
    for (const one of recovered) yield* reportRecovery(one);
    yield* check("settle interrupted MCP uploads", () =>
      UploadClaims.settleAll(db),
    );
  }
  const homes = yield* Homes.prepareEffect(driveStore, homesPath);
  if (homes.kind === "refused")
    return yield* new ServerFailure({ message: homes.message });
  if (homes.created)
    yield* Console.info(`Nimbus created ${homes.path} to hold home folders.`);
  const results = yield* EventLoopStalls.trackEffect(
    "home folder setup",
    Homes.backfillEffect(driveStore),
  );
  for (const home of results)
    if (home.kind === "failed") yield* Console.error(home.message);
    else yield* Console.info(`Nimbus created the home folder ${home.path}.`);
});

function subscribe(
  supervision: Supervision,
  incoming: Queue.Enqueue<LifecycleMessage>,
  clock: Clock.Clock,
  build: string | null,
  startupMs: number,
) {
  const send = (message: LifecycleMessage) => {
    Queue.offerUnsafe(incoming, message);
  };
  const shutdown = () =>
    send({ kind: "drain", deadline: clock.currentTimeMillisUnsafe() + 30_000 });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (supervision.kind === "supervised") {
    UpdateRequests.connect(supervision.updates);
    // What the schedule installed at its quiet hour, recorded by the server serving then.
    supervision.updates.onAudit((entry) =>
      recordAudit({
        action: entry.action,
        actor: { type: "system" },
        target: { type: "release", id: entry.release || "unchanged" },
        details: { message: entry.message.slice(0, 500), scheduled: true },
      }),
    );

    supervision.onLifecycle(send);
    supervision.onDisconnect(shutdown);
    supervision.send({ kind: "ready", build, startupMs });
  }
  return () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
}

function serverHost(
  listener: ReturnType<typeof listen>,
  supervision: Supervision,
  retentionDays: number,
) {
  const { server } = listener;
  return Layer.succeed(ServerHost, {
    catalogs: watchLibraryCatalogsEffect(),
    cleanup: cleanup(retentionDays),
    backfill,
    recover: (message) => recover(supervision, message),
    stop: Effect.tryPromise({
      try: listener.stop,
      catch: (cause) =>
        new ServerFailure({ message: "Nimbus shutdown failed.", cause }),
    }),
    collect: Effect.sync(() => Bun.gc(true)),
    report: Effect.sync(() => {
      if (supervision.kind === "supervised")
        supervision.send({ kind: "in-flight", count: server.pendingRequests });
    }),
    // The deadline also applies to in-progress writes and flushes. Exit without joining them.
    force: Effect.gen(function* () {
      yield* Console.error(
        `Nimbus reached its drain deadline with ${server.pendingRequests} responses still being sent. Closing their connections.`,
      );
      void server.stop(true);
      if (supervision.kind === "supervised")
        supervision.send({ kind: "drained", forced: true });
      client.close();
    }).pipe(Effect.ensuring(Effect.sync(() => process.exit(1)))),
    // An update that replaced this server ends shortly after it takes over, and only this server
    // records it. A full restart ends only after this server exits, so the wait is short, and
    // comes after the other entries are written: the drain deadline may cut it off.
    flush: flushAuditEffect.pipe(
      Effect.andThen(flushActivityEffect),
      Effect.andThen(
        Effect.timeoutOption(
          Effect.promise(UpdateRequests.settled),
          "5 seconds",
        ),
      ),
      Effect.andThen(flushAuditEffect),
    ),
  });
}

const start = Effect.fn("Server.start")(function* (
  supervision: Supervision,
  startedAt: number,
) {
  const replacing =
    supervision.kind === "supervised" && supervision.predecessor;
  // db/index opens SQLite on import. Keep the installation until every user of it
  // has finished and the connection has closed, including on partial startup.
  const installation = yield* Scope.fork(yield* Effect.scope);
  yield* Effect.addFinalizer(() => Effect.sync(() => client.close()));
  const settings = yield* ServerConfig.read();
  if (settings.mode !== "test")
    yield* Effect.acquireRelease(
      Effect.sync(() => EventLoopStalls.start()),
      (stop) => Effect.sync(stop),
    );
  const trustedProxies = yield* check("parse trusted proxies", () =>
    TrustedProxies.parse(settings.proxies),
  );
  const retentionDays = yield* check("parse audit retention", () =>
    AuditRetention.parse(settings.retention),
  );
  const homesPath = yield* Homes.containerPathEffect();
  const mcp = readMcpConfig();
  if (mcp.kind === "misconfigured")
    return yield* new ServerFailure({
      message: `Nimbus did not start: ${mcp.message}`,
    });
  yield* Console.info(
    mailConfig.kind === "smtp"
      ? `Nimbus email is enabled through ${mailConfig.host}:${mailConfig.port}.`
      : "Nimbus email is off. Administrators reset forgotten passwords.",
  );
  const origin = yield* check(
    "read public address",
    () => new URL(settings.url),
  );
  const securityMode = {
    development: settings.mode !== "production",
    https: origin.protocol === "https:",
  };
  const configRoot = yield* check("check storage configuration", () => {
    backupsToKeep();
    requireDataRoot();
    return getConfigRoot();
  });

  // The supervisor holds the installation lock. Each of its servers holds a lease
  // until the database closes, even if its supervisor dies first.
  yield* InstallationLock.hold(
    configRoot,
    supervision.kind === "supervised" ? ServerRun.processId() : undefined,
  ).pipe(Scope.provide(installation));
  if (supervision.kind === "standalone")
    yield* InstallationLock.awaitLeasesEffect(configRoot);
  else if (!supervision.supervisorAlive())
    return yield* new ServerFailure({
      message:
        "Nimbus stopped this server before it served anything: the supervisor that started it is gone.",
    });
  yield* check("check database permissions", () =>
    DatabaseFiles.requireWritable(client, databasePath),
  );
  // A newer release may have migrated this database, as when the container is recreated from an
  // older image or rolled back across a migration. Running older code on a newer schema is safe
  // only for migrations that release declared safe beside an older server.
  const newer = yield* check("check newer database migrations", () =>
    MigrationGate.newerRelease(client),
  );
  if (newer.kind === "unsafe") {
    return yield* new ServerFailure({
      message: `Nimbus did not start: a newer Nimbus release migrated this database (${newer.migrations.join(", ")}), and this older release could misread or damage what those migrations changed. Nothing was changed. Run the newer release again: pull the image it came with, or if it was installed in Settings, recreate the container as before and the supervisor starts it. To go back to this release instead, restore the backup taken before those migrations from ${Path.join(configRoot, "backups")} and start again.`,
    });
  }
  if (newer.kind === "safe")
    yield* Console.info(
      `Nimbus runs on a database a newer release migrated (${newer.migrations.join(", ")}); that release declared those migrations safe beside an older server.`,
    );
  // Beside an older server, only migrations the release declares safe beside it may run; any
  // other means a full restart, which the supervisor makes instead of this handover.
  if (replacing) {
    const gate = yield* check("check migration handover", () =>
      MigrationGate.check(client),
    );
    if (gate.kind === "full-restart" && supervision.kind === "supervised") {
      yield* Console.info(
        `Nimbus needs a full restart rather than one without downtime: ${gate.reason}. Nothing was migrated; the supervisor stops every server and starts this one alone.`,
      );
      supervision.send({ kind: "needs-full-restart", reason: gate.reason });
      return NEEDS_FULL_RESTART_EXIT;
    }
  }

  yield* Effect.acquireRelease(
    Effect.sync(() => MediaCache.connect(configRoot)),
    (disconnect) => Effect.sync(disconnect),
  );
  const workers = yield* Scope.fork(yield* Effect.scope, "parallel");
  const indexes = yield* Effect.acquireRelease(Scope.make(), (scope, exit) =>
    Scope.close(scope, exit).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Console.error(
            "Nimbus could not finish stopping the indexes. The next crawl will check for missing changes.",
            Cause.squash(cause),
          ),
      ),
    ),
  ).pipe(Scope.provide(workers));
  yield* Layer.buildWithScope(fileWatcherLayer, indexes);
  // Delay migrations until the new index is ready to minimize time on a shared schema.
  if (supervision.kind === "supervised") yield* searchIndexedEffect;
  yield* upgradeDatabaseEffect(
    client,
    backups()
      .runEffect()
      .pipe(Effect.map(({ name }) => Path.join(configRoot, "backups", name))),
  );
  yield* check("connect server services", () =>
    connectServices(configRoot, supervision),
  );
  yield* prepareDrive(replacing, homesPath);

  const shell = yield* AppShell.startEffect(
    securityMode,
    supervision.kind === "supervised" ? supervision.previousAssets : [],
  );
  if (supervision.kind === "supervised") yield* awaitReadiness();
  const listener = yield* Effect.acquireRelease(
    check("listen for requests", () =>
      listen({
        port: settings.port,
        supervised: supervision.kind === "supervised",
        trustedProxies,
        shell,
        securityMode,
        origin,
      }),
    ),
    (listening, exit) =>
      Exit.isFailure(exit)
        ? Effect.promise(() => listening.server.stop(true))
        : Effect.void,
  );
  const incoming = yield* Effect.acquireRelease(
    Queue.unbounded<LifecycleMessage>(),
    Queue.shutdown,
  );
  const clock = yield* Clock.Clock;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      subscribe(
        supervision,
        incoming,
        clock,
        shell.build,
        Math.round(performance.now() - startedAt),
      ),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  yield* Console.info(
    `Nimbus is ready at http://localhost:${listener.server.port}`,
  );
  yield* serve(incoming, workers, replacing).pipe(
    Effect.provide(serverHost(listener, supervision, retentionDays)),
  );
  return 0;
});

const main = Effect.gen(function* () {
  const startedAt = performance.now();
  yield* check("read server run", ServerRun.current);
  const supervised = Supervision.fromProcess();
  if (!supervised.ok) return yield* new ServerFailure(supervised.error);
  const supervision = supervised.value;
  const code = yield* Effect.scoped(start(supervision, startedAt));
  if (code === 0 && supervision.kind === "supervised")
    supervision.send({ kind: "drained", forced: false });
  return code;
});

const result = await Effect.runPromiseExit(main);
if (Exit.isFailure(result)) {
  console.error(Cause.pretty(result.cause));
  process.exit(1);
}
process.exit(result.value);
