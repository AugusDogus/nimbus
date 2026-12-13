import path from "node:path";
import { getDataRoot } from "@nimbus/api/data-root";
import { Homes } from "@nimbus/api/homes";
import { PendingChanges } from "@nimbus/api/pending-changes";
import { client, databasePath, db } from "./db";
import { DatabaseFiles } from "./db/database-files";
import { upgradeDatabase } from "./db/migrate-database";
import { createDriveStore } from "./drive-store";
import { DavLockStore } from "./dav-lock-store";
import {
  setFileLockStore,
  setScopeAuthority,
} from "@nimbus/api/file-mutations";
import { handleWebDAV } from "./webdav";
import { cleanExpiredData } from "./maintenance";
import {
  flushAudit,
  recordAudit,
  runWithAuditRequest,
  setAuditSink,
} from "@nimbus/api/audit";
import { AuditRetention, createAuditSink, purgeAuditEvents } from "./audit-log";
import { flushActivity, setActivitySink } from "@nimbus/api/file-activity";
import { FileActivityStore } from "./file-activity-store";
import { ActivityBackfill } from "./activity-backfill";
import { ClientIp, clientIpHeader, TrustedProxies } from "./client-ip";
import { mailConfig } from "./mail";
import { EventStreams } from "./event-streams";
import { SecurityHeaders } from "./security-headers";
import { HttpRoutes } from "./http-routes";
import { AppShell } from "./app-shell";
import { AuthPages } from "./auth-pages";
import { PageBootstrap } from "./page-bootstrap";
import { PageSkeleton } from "./page-skeleton";
import { PublicPages } from "./public-pages";
import { SameSiteRedirect } from "./same-site-redirect";
import { backups, backupsToKeep } from "./backup";
import { readMcpConfig } from "./mcp/config";
import { getConfigRoot, requireDataRoot } from "./storage-paths";
import { MediaCache } from "./media-cache";
import { ensureFileWatcher, stopFileWatcher } from "./file-watcher";
import { watchLibraryCatalogs } from "./libraries/library-runtime";
import { Transfers } from "./libraries/transfers";
import { searchIndexed } from "./search-bridge";
import { GET as readiness } from "./routes/health";
import { Supervision, type LifecycleMessage } from "./supervisor/supervision";
import { UpdateRequests } from "./updates/update-requests";
import { ServerRun } from "@nimbus/api/server-run";
import { InstallationLock } from "./installation-lock";
import { MigrationGate } from "./db/migration-gate";
import { EventLoopStalls } from "./event-loop-stalls";
import { UploadClaims } from "./mcp/upload-claims";
import { NEEDS_FULL_RESTART_EXIT } from "./supervisor/protocol";
import { GuessBudgets } from "./guess-budgets";

const startedAt = performance.now();
// The run starts now, before any link or receipt is issued, and a bad one stops startup.
ServerRun.current();
// Under the supervisor this server is one of possibly several, replaced without downtime.
const supervised = Supervision.fromProcess();
if (!supervised.ok) throw new Error(supervised.error.message);
const supervision = supervised.value;
// One line whenever this server's event loop was blocked for over a second, naming the
// background job that was running if one was; see EventLoopStalls.
if (process.env.NODE_ENV !== "test") EventLoopStalls.start();
/**
 * Work only one server may do, which `active` starts: the server taking new connections scans
 * library catalogs, runs the hourly cleanup and reads earlier file history. A server with no
 * predecessor is active from the start.
 */
const active = Promise.withResolvers<void>();
const replacing = supervision.kind === "supervised" && supervision.predecessor;
if (!replacing) active.resolve();
/** Set once this server started to drain; see `drain`. */
let draining = false;

const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(
    "PORT must be a number between 0 and 65535, where 0 listens on any free port.",
  );
}
// Without BETTER_AUTH_URL the public address is localhost on PORT, unknown before listening.
if (port === 0 && !process.env.BETTER_AUTH_URL) {
  throw new Error(
    "PORT is 0, so Nimbus would listen on a port it cannot know in advance. Set BETTER_AUTH_URL to the address Nimbus is reached at. Nimbus did not start.",
  );
}
if (
  !process.env.BETTER_AUTH_SECRET ||
  process.env.BETTER_AUTH_SECRET.length < 32
) {
  throw new Error(
    "Set BETTER_AUTH_SECRET to a random value of at least 32 characters. Run bun run setup for local setup.",
  );
}
const trustedProxies = TrustedProxies.parse(process.env.NIMBUS_TRUSTED_PROXIES);
const auditRetentionDays = AuditRetention.parse(
  process.env.NIMBUS_AUDIT_RETENTION_DAYS,
);
const homesPath = Homes.containerPath();
const mcp = readMcpConfig();
if (mcp.kind === "misconfigured")
  throw new Error(`Nimbus did not start: ${mcp.message}`);
console.info(
  mailConfig.kind === "smtp"
    ? `Nimbus email is enabled through ${mailConfig.host}:${mailConfig.port}.`
    : "Nimbus email is off. Administrators reset forgotten passwords.",
);
const origin = new URL(
  process.env.BETTER_AUTH_URL ?? `http://localhost:${port}`,
);
const securityMode = {
  development: process.env.NODE_ENV !== "production",
  https: origin.protocol === "https:",
};
const commonHeaders = SecurityHeaders.common(securityMode);
backupsToKeep();
requireDataRoot();
// On its own, this server holds the installation for its lifetime; the supervisor holds it for
// every server it runs.
const installation =
  supervision.kind === "standalone"
    ? InstallationLock.acquire(getConfigRoot())
    : null;
if (installation && !installation.ok)
  throw new Error(installation.error.message);
if (supervision.kind === "standalone") {
  // Servers a supervisor that died left behind still use the database.
  const earlier = await InstallationLock.awaitLeases(getConfigRoot());
  if (!earlier.ok) throw new Error(earlier.error.message);
} else {
  // Held for this process's life, so a supervisor started after its own died waits for it.
  const lease = InstallationLock.lease(getConfigRoot(), ServerRun.processId());
  if (!lease.ok) throw new Error(lease.error.message);
  // Its file goes with it; one a crash leaves is cleared when the next supervisor starts.
  process.on("exit", () => lease.value.release());
  // Its supervisor may have died before the lease was taken, and the next one not waited.
  if (!supervision.supervisorAlive()) {
    console.error(
      "Nimbus stopped this server before it served anything: the supervisor that started it is gone.",
    );
    process.exit(1);
  }
}
DatabaseFiles.requireWritable(client, databasePath);
// A newer release may have migrated this database, as when the container is recreated from an
// older image or rolled back across a migration. Running older code on a newer schema is safe
// only for migrations that release declared safe beside an older server.
const newer = MigrationGate.newerRelease(client);
if (newer.kind === "unsafe") {
  console.error(
    `Nimbus did not start: a newer Nimbus release migrated this database (${newer.migrations.join(", ")}), and this older release could misread or damage what those migrations changed. Nothing was changed. Run the newer release again: pull the image it came with, or if it was installed in Settings, recreate the container as before and the supervisor starts it. To go back to this release instead, restore the backup taken before those migrations from ${path.join(getConfigRoot(), "backups")} and start again.`,
  );
  process.exit(1);
}
if (newer.kind === "safe")
  console.info(
    `Nimbus runs on a database a newer release migrated (${newer.migrations.join(", ")}); that release declared those migrations safe beside an older server.`,
  );
// Beside an older server, only migrations the release declares safe beside it may run; any
// other means a full restart, which the supervisor makes instead of this handover.
if (replacing) {
  const gate = MigrationGate.check(client);
  if (gate.kind === "full-restart" && supervision.kind === "supervised") {
    console.info(
      `Nimbus needs a full restart rather than one without downtime: ${gate.reason}. Nothing was migrated; the supervisor stops every server and starts this one alone.`,
    );
    supervision.send({ kind: "needs-full-restart", reason: gate.reason });
    process.exit(NEEDS_FULL_RESTART_EXIT);
  }
}
// Live updates and search follow the data root from here on, now that it is known to exist.
const disconnectMedia = MediaCache.connect(getConfigRoot());
await ensureFileWatcher();
// A supervised server takes over with search complete, and migrates only then, so a server it
// replaces runs against a newer schema for as short a time as possible.
if (supervision.kind === "supervised") await searchIndexed();
await upgradeDatabase(client, async () =>
  path.join(getConfigRoot(), "backups", (await backups().run()).name),
);
// The config root holds the database and its backups, so it is as private as they are.
DatabaseFiles.restrictDirectory(getConfigRoot());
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
const store = createDriveStore(db);
// Changes a crash cut between their filesystem and database steps. A server that starts with
// no other on the installation (InstallationLock) recovers all of them before any request:
// whoever recorded them has died. Beside other servers it recovers nothing at startup; the
// supervisor asks it to settle each server's changes once that server has exited.
if (!replacing) {
  for (const recovered of await EventLoopStalls.track("crash recovery", () =>
    PendingChanges.recover(store, getDataRoot()),
  ))
    (recovered.outcome === "unclear" ? console.warn : console.info)(
      PendingChanges.describe(recovered),
    );
  // So did every MCP upload: none is running, though some may have put their content in place.
  UploadClaims.settleAll(db);
}
const homesContainer = await Homes.prepare(store, homesPath);
if (homesContainer.kind === "refused") throw new Error(homesContainer.message);
if (homesContainer.created)
  console.info(`Nimbus created ${homesContainer.path} to hold home folders.`);
for (const home of await EventLoopStalls.track("home folder setup", () =>
  Homes.backfill(store),
))
  if (home.kind === "failed") console.error(home.message);
  else console.info(`Nimbus created the home folder ${home.path}.`);
let stopCatalogs: (() => void) | null = null;
void active.promise.then(() => {
  if (!draining) stopCatalogs = watchLibraryCatalogs();
});
const shell = await AppShell.start(
  securityMode,
  supervision.kind === "supervised" ? supervision.previousAssets : [],
);
const routes = HttpRoutes.create({ shell, mode: securityMode });
// Aborted at shutdown, which ends live event streams so the server can drain.
const streams = new AbortController();

const textResponse = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });

// The MCP consent page grants access with one click, so no OAuth response may be framed.
const unframeable = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
};

/**
 * Adds `headers` to `response`. Responses from `fetch` and `Response.redirect` have read-only
 * headers, so those are copied; others are changed in place, which keeps file bodies on Bun's
 * zero-copy path.
 */
function withHeaders(
  response: Response,
  headers: Record<string, string>,
  { replace }: { replace: boolean },
) {
  const apply = (target: Headers) => {
    for (const [name, value] of Object.entries(headers))
      if (replace || !target.has(name)) target.set(name, value);
  };
  try {
    apply(response.headers);
    return response;
  } catch {
    const copy = new Headers(response.headers);
    apply(copy);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: copy,
    });
  }
}

/** WebDAV compares Destination URLs with the request URL, which names the public origin. */
function webDavRequest(request: Request, url: URL) {
  return new Request(new URL(url.pathname, origin), request);
}

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname === "/dav" || pathname.startsWith("/dav/")) {
    // URL parsing splits off a query or fragment, which would retarget a DELETE or MOVE at the
    // parent folder. WebDAV never uses either, so a raw ? or # is a file name sent unencoded.
    if (/[?#]/.test(request.url))
      return textResponse(
        400,
        "WebDAV request URLs cannot contain ? or #. Nothing was changed. Percent-encode them in file names as %3F and %23.",
      );
    return handleWebDAV(webDavRequest(request, url));
  }
  if (HttpRoutes.owns(pathname)) {
    const handler = routes.find(pathname);
    const response = handler
      ? await handler(request)
      : textResponse(
          404,
          `Nothing is served at ${pathname}. Check the address.`,
        );
    if (pathname.startsWith("/oauth/"))
      return withHeaders(response, unframeable, { replace: false });
    // The app compares it with its own, to say when Nimbus was updated while it was open.
    return shell.build && pathname.startsWith("/api/trpc/")
      ? withHeaders(
          response,
          { "Nimbus-Build": shell.build },
          { replace: true },
        )
      : response;
  }
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(`${request.method} is not supported here.`, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  // In development Vite answers every path, so only documents skip it for the page.
  const page = AppShell.wantsPage(request);
  if (!page || !securityMode.development) {
    const file = await shell.file(request, pathname);
    // Fonts load in previews' sandboxed frames too, whose origin is opaque: a font is fetched
    // with CORS, so it needs this to load there. They are the same for everyone.
    if (file && /\.woff2?$/.test(pathname))
      return withHeaders(
        file,
        { "Access-Control-Allow-Origin": "*" },
        { replace: true },
      );
    if (file) return file;
    if (!page) return textResponse(404, `Nothing is served at ${pathname}.`);
  }
  const authPage = await AuthPages.render(request, url, shell, securityMode);
  if (authPage?.kind === "redirect")
    return SameSiteRedirect.response(authPage.location);
  if (authPage)
    return AppShell.htmlResponse(request, authPage.html, authPage.headers);
  const publicPage = await PublicPages.render(
    request,
    pathname,
    shell,
    securityMode,
  );
  if (publicPage)
    return AppShell.htmlResponse(request, publicPage.html, publicPage.headers);
  const kind = shell.route(pathname)?.kind ?? null;
  const bootstrap = await PageBootstrap.load(request, kind);
  if (bootstrap.kind === "redirect")
    return SameSiteRedirect.response(bootstrap.location);
  const nonce = SecurityHeaders.nonce();
  return AppShell.htmlResponse(
    request,
    await shell.html(nonce, pathname, {
      data: bootstrap.data,
      skeleton: PageSkeleton.markup(
        kind,
        bootstrap,
        pathname,
        request.headers.get("cookie"),
        new URL(request.url).searchParams,
      ),
      requests: bootstrap.requests,
    }),
    new Headers(SecurityHeaders.document(nonce, securityMode)),
  );
}

// With reusePort, requests reach a server the moment it listens, so a supervised one listens
// only once its readiness check passes; the server it replaces keeps serving meanwhile.
if (supervision.kind === "supervised")
  for (let attempt = 0; !(await readiness()).ok; attempt++) {
    if (attempt === 0)
      console.error(
        "Nimbus waits for its readiness check to pass before it listens; the server it replaces keeps serving meanwhile.",
      );
    await Bun.sleep(1000);
  }

const server = Bun.serve({
  port,
  hostname: "0.0.0.0",
  // Lets the next server listen on the same port before this one leaves it.
  reusePort: supervision.kind === "supervised",
  development: false,
  // Bun's maximum. Event streams opt out of the timeout entirely.
  idleTimeout: 255,
  // Uploads stream to disk, so the body size is limited by storage, not memory.
  maxRequestBodySize: Number.MAX_SAFE_INTEGER,
  async fetch(request, server) {
    // Derive the client address once, from the socket and trusted proxies only.
    const ip = ClientIp.resolve(
      server.requestIP(request)?.address,
      request.headers.get("x-forwarded-for") ?? undefined,
      trustedProxies,
    );
    request.headers.set(clientIpHeader, ip);
    const userAgent = request.headers.get("user-agent") ?? undefined;
    const events = EventStreams.requested(request);
    const incoming = events
      ? new Request(request, {
          signal: AbortSignal.any([request.signal, streams.signal]),
        })
      : request;
    try {
      const response = await runWithAuditRequest({ ip, userAgent }, () =>
        route(incoming),
      );
      // Only once the answer is an event stream; reading the request stays under the timeout.
      if (EventStreams.untimed(request, response)) server.timeout(request, 0);
      return withHeaders(response, commonHeaders, { replace: true });
    } catch (error) {
      // Query strings and MCP upload link paths carry credentials, so neither is logged.
      console.error(
        `Nimbus request failed: ${request.method} ${new URL(request.url).pathname.replace(/^(\/api\/mcp\/upload\/).*/, "$1…")}`,
        error,
      );
      return withHeaders(
        textResponse(
          500,
          "The request failed. Check the server logs and try again.",
        ),
        commonHeaders,
        { replace: true },
      );
    }
  },
});
console.info(`Nimbus is ready at http://localhost:${server.port}`);

let pendingCleanup: Promise<void> | undefined;
function cleanup() {
  pendingCleanup ??= Promise.all([
    EventLoopStalls.track("retention cleanup", () =>
      cleanExpiredData(store, getDataRoot()),
    ),
    EventLoopStalls.track("audit log purge", () =>
      purgeAuditEvents(db, auditRetentionDays),
    ),
    // File histories are kept as long as the audit log.
    EventLoopStalls.track("file activity purge", () =>
      FileActivityStore.purge(
        db,
        Date.now() - auditRetentionDays * 24 * 60 * 60 * 1000,
      ),
    ),
  ])
    .then(() => undefined)
    .catch((error: unknown) =>
      console.error(
        "Nimbus retention cleanup failed. Remaining items will be retried in one hour.",
        error,
      ),
    )
    .then(() =>
      EventLoopStalls.track("daily backup check", () => backups().runIfDue()),
    )
    .then((backup) => {
      if (backup)
        recordAudit({
          action: "backup.created",
          actor: { type: "system" },
          target: { type: "backup", id: backup.name },
          details: { size: backup.size, scheduled: true },
        });
    })
    .catch((error: unknown) =>
      console.error(
        "Nimbus daily database backup failed. The database and earlier backups are unchanged; it will be retried in one hour.",
        error,
      ),
    )
    .finally(() => {
      pendingCleanup = undefined;
    });
  return pendingCleanup;
}
let pendingBackfill: Promise<void> | undefined;
/** Earlier file history from the audit log, once, in the background; see ActivityBackfill. */
async function backfillActivity() {
  try {
    const outcome = await EventLoopStalls.track("file history backfill", () =>
      ActivityBackfill.run(client, {
        dataRoot: getDataRoot(),
        shouldStop: () => draining,
      }),
    );
    if (outcome.kind !== "finished") return;
    const skipped = Object.entries(outcome.skipped)
      .map(([reason, count]) => `${count} ${reason}`)
      .join(", ");
    if (outcome.written > 0 || skipped)
      console.info(
        `Nimbus read ${outcome.written} earlier file history events from the audit log in ${outcome.ms} ms.${skipped ? ` Left out, as the item each was about could not be told for sure: ${skipped}.` : ""}`,
      );
  } catch (error) {
    console.error(
      "Nimbus could not read earlier file history from the audit log. History recorded since is unaffected; it is retried at the next start, after the events already read.",
      error,
    );
  }
}

let cleanupTimer: ReturnType<typeof setInterval> | null = null;
void active.promise.then(() => {
  if (draining) return;
  void cleanup();
  pendingBackfill = backfillActivity();
  cleanupTimer = setInterval(() => void cleanup(), 60 * 60 * 1000);
  cleanupTimer.unref();
});

/**
 * Stop accepting connections, and finish what was started: graceful `server.stop()` closes the
 * listener at once and resolves once every response already started has been sent, however
 * long that takes, such as a film streamed to a player. Live event streams end now, so their
 * clients reconnect to the next server. Work this server no longer needs stops too: the file
 * watcher, the search index and its worker, catalog scans and the hourly cleanup. What open
 * responses need stays: their file descriptors, the database, and the checks between chunks
 * that cut off a disconnected device. Past `deadline` (epoch milliseconds) the remaining
 * responses are cut. A later call may bring the deadline forward.
 */
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
let deadlineAt = Number.POSITIVE_INFINITY;
function drain(deadline: number) {
  if (deadline < deadlineAt) {
    deadlineAt = deadline;
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(
      () => {
        console.error(
          `Nimbus reached its drain deadline with ${server.pendingRequests} responses still being sent. Closing their connections.`,
        );
        void server.stop(true);
        void finish(true);
      },
      Math.max(0, deadline - Date.now()),
    );
  }
  if (draining) return;
  draining = true;
  const stopped = server.stop();
  streams.abort();
  if (cleanupTimer) clearInterval(cleanupTimer);
  stopCatalogs?.();
  const indexesStopped = stopFileWatcher().catch((error: unknown) => {
    console.error(
      "Nimbus could not finish stopping the indexes. The next crawl will check for missing changes.",
      error,
    );
  });
  // Give back what the stopped work held, once the search worker has ended.
  setTimeout(() => Bun.gc(true), 2_000).unref();
  if (supervision.kind === "supervised") {
    const report = () =>
      supervision.send({ kind: "in-flight", count: server.pendingRequests });
    report();
    setInterval(report, 10_000).unref();
  }
  void Promise.all([stopped, indexesStopped]).then(() => finish(false));
}

let finishing: Promise<void> | null = null;
function finish(forced: boolean) {
  // Past the deadline nothing more is waited for, not even cleanup still running.
  if (forced) {
    if (supervision.kind === "supervised")
      supervision.send({ kind: "drained", forced });
    client.close();
    process.exit(1);
  }
  finishing ??= (async () => {
    await pendingCleanup;
    // It stops after the batch it is writing, now that the server drains.
    await pendingBackfill;
    await flushAudit();
    await flushActivity();
    disconnectMedia();
    client.close();
    if (supervision.kind === "supervised")
      supervision.send({ kind: "drained", forced: false });
    process.exit(0);
  })().catch((error: unknown) => {
    console.error("Nimbus shutdown failed.", error);
    process.exit(1);
  });
  return finishing;
}

// On its own, a stop signal drains for 30 seconds, as a container stop allows.
const shutdown = () => drain(Date.now() + 30_000);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

/**
 * Settle what an exited server process left unfinished. Each grant of its fence is released as
 * soon as the changes inside it are settled; a change that keeps failing keeps only its own grant
 * fenced, and is tried again every 10 seconds. The supervisor counts the recovery as done only
 * when `recovered` says so: until then it asks the next active server if this one exits.
 */
async function settleFor(
  message: Extract<LifecycleMessage, { kind: "recover" }>,
): Promise<void> {
  if (supervision.kind !== "supervised") return;
  const { send } = supervision;
  let fence = message.fence;
  for (;;) {
    let failures = 0;
    try {
      // Its MCP uploads stopped with it, perhaps after their content was in place.
      UploadClaims.settleOwnedBy(db, message.owner);
      const released = new Set<number>();
      const { recovered, failed } = await PendingChanges.recoverOwned(
        store,
        getDataRoot(),
        message.owner,
        fence,
        (grant) => {
          released.add(grant);
          send({ kind: "fence-release", id: message.id, grant });
        },
      );
      fence = fence.filter((held) => !released.has(held.grant));
      for (const one of recovered)
        (one.outcome === "unclear" ? console.warn : console.info)(
          PendingChanges.describe(one),
        );
      for (const one of failed)
        console.error(
          `Nimbus could not settle a change server process ${message.owner} left unfinished at ${one.path}, so ${one.path} stays locked against changes until it can; it tries again in 10 seconds. Check that Nimbus can read and write it (permissions, a disk or mount that went away), then wait for the next try.`,
          one.error,
        );
      failures = failed.length;
    } catch (error) {
      console.error(
        `Nimbus could not read or settle what server process ${message.owner} left unfinished, so the items involved stay locked; it tries again in 10 seconds. Check that the database is writable.`,
        error,
      );
      failures = 1;
    }
    if (failures === 0) return send({ kind: "recovered", id: message.id });
    await Bun.sleep(10_000);
    if (draining) return;
  }
}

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
  supervision.onLifecycle((message) => {
    switch (message.kind) {
      case "drain":
        drain(message.deadline);
        return;
      case "active":
        active.resolve();
        return;
      case "recover":
        void EventLoopStalls.track(
          "settling of an exited server's unfinished changes",
          () => settleFor(message),
        );
        return;
    }
  });
  // Without its supervisor nothing can hand this server over: it stops as a container would.
  supervision.onDisconnect(shutdown);
  supervision.send({
    kind: "ready",
    build: shell.build,
    startupMs: Math.round(performance.now() - startedAt),
  });
}
