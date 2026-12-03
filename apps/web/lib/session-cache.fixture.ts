/**
 * A second server process for session-cache.handover.test.ts, as during an update handover: Nimbus's
 * Better Auth over the same database file, with its own session memo. GET /session answers what
 * the memo says the request's cookies are signed in as, and how many real lookups it has made;
 * /api/auth/* is Better Auth itself.
 *
 *   bun session-cache.fixture.ts <database file> <secret> <origin>
 *
 * Prints the port it listens on, then serves until killed.
 */
import { z } from "zod";
import { openDatabase } from "../server/db/connection";
import { createNimbusAuth, handleAuthRequest } from "./nimbus-auth";
import { SessionCache } from "./session-cache";

const [databaseFile, secret, origin] = process.argv.slice(2);
if (!databaseFile || !secret || !origin)
  throw new Error(
    "Usage: bun session-cache.fixture.ts <database file> <secret> <origin>",
  );

const { sqlite, db } = openDatabase(databaseFile);
const auth = createNimbusAuth({
  db,
  oidc: { kind: "disabled" },
  sendMail: null,
  origin: { kind: "configured", url: new URL(origin) },
  trustedOrigins: [],
  secret,
});
let lookups = 0;
const sessions = SessionCache.create({
  lookup: (headers) => {
    lookups += 1;
    return auth.api.getSession({ headers });
  },
  epoch: SessionCache.epochOf(sqlite),
});
const signedIn = z.object({
  user: z.object({ id: z.string(), role: z.string() }),
});

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    // Better Auth itself, so a change can be made on this server too.
    if (new URL(request.url).pathname.startsWith("/api/auth/"))
      return handleAuthRequest(auth, request);
    const found = signedIn.safeParse(await sessions.get(request.headers));
    return Response.json({
      user: found.success ? found.data.user : null,
      lookups,
    });
  },
});
console.log(server.port);
