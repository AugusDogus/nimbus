import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { openDatabase } from "../server/db/connection";
import { clientIpHeader } from "../server/client-ip";
import type { MailMessage } from "../server/mail";
import {
  createTestAuth,
  testOrigin,
  testSecret,
  type TestAuth,
} from "./auth-testing";
import { SessionCache } from "./session-cache";

/**
 * Two server processes over one database, as during an update handover: this one, and a child
 * running session-cache.fixture.ts, each with its own session memo. Every way a session ends or
 * an account changes, made on one of them, shows on the very next request on both.
 */
let directory: string;
let databaseFile: string;
let t: TestAuth;
let child: Subprocess<"ignore", "pipe", "inherit">;
let childOrigin: string;
const sent: MailMessage[] = [];
let lookupsHere = 0;
let sessions: SessionCache<unknown>;
let admin: { id: string; cookie: string };

let addresses = 0;
const nextAddress = () => {
  addresses += 1;
  return `203.0.113.${addresses}`;
};

async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return text.trim();
}

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "nimbus-sessions-"));
  databaseFile = path.join(directory, "db.sqlite");
  t = await createTestAuth(
    {
      sendMail: async (message) => {
        sent.push(message);
      },
    },
    { databaseFile },
  );
  sessions = SessionCache.create({
    lookup: (headers) => {
      lookupsHere += 1;
      return t.auth.api.getSession({ headers });
    },
    epoch: SessionCache.epochOf(t.sqlite),
  });
  admin = await t.createUser("admin@example.test");
  child = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dir, "session-cache.fixture.ts"),
      databaseFile,
      testSecret,
      testOrigin,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  childOrigin = `http://127.0.0.1:${await firstLine(child.stdout)}`;
});

afterAll(async () => {
  child.kill();
  await child.exited;
  await t.close();
  await rm(directory, { recursive: true, force: true });
});

const userShape = z.object({ id: z.string(), role: z.string() });
const answer = z.object({ user: userShape.nullable(), lookups: z.number() });
type Seen = { user: z.infer<typeof userShape> | null; lookedUp: boolean };

/** Who this process's memo says `cookie` is signed in as. */
async function here(cookie: string): Promise<Seen> {
  const before = lookupsHere;
  const found = z
    .object({ user: userShape })
    .safeParse(await sessions.get(new Headers({ cookie })));
  return {
    user: found.success ? found.data.user : null,
    lookedUp: lookupsHere > before,
  };
}

let lookupsThere = 0;
/** Who the other process's memo says `cookie` is signed in as. */
async function there(cookie: string): Promise<Seen> {
  const response = await fetch(`${childOrigin}/session`, {
    headers: { cookie },
  });
  const { user, lookups } = answer.parse(await response.json());
  const lookedUp = lookups > lookupsThere;
  lookupsThere = lookups;
  return { user, lookedUp };
}

const onBoth = async (cookie: string) => [
  await here(cookie),
  await there(cookie),
];

/** Signs `cookie` in on both processes and checks each then answers it from memory. */
async function remembered(cookie: string) {
  await onBoth(cookie);
  for (const seen of await onBoth(cookie)) {
    expect(seen.user).not.toBeNull();
    expect(seen.lookedUp).toBe(false);
  }
}

/** Who both processes now say `cookie` is signed in as: [this one, the other]. */
const nowOnBoth = async (cookie: string) =>
  (await onBoth(cookie)).map((seen) => seen.user?.role ?? null);

let members = 0;
/** A new member account, signed in twice: two sessions, as two browsers. */
async function member() {
  members += 1;
  const email = `member${members}@example.test`;
  const created = await t.request("POST", "/admin/create-user", {
    cookie: admin.cookie,
    body: { email, password: t.password, name: `Sam ${members}`, role: "user" },
  });
  expect(created.status).toBe(200);
  const { user } = z
    .object({ user: z.object({ id: z.string() }) })
    .parse(await created.json());
  return {
    id: user.id,
    email,
    cookie: await t.signIn(email, nextAddress()),
    second: await t.signIn(email, nextAddress()),
  };
}

const ok = (response: Response) => expect(response.status).toBe(200);

const asAdmin = (endpoint: string, body: unknown) =>
  t.request("POST", endpoint, { cookie: admin.cookie, body });

describe("a change on one server shows on the next request on both", () => {
  test("signing out", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(await t.request("POST", "/sign-out", { cookie: sam.cookie, body: {} }));
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("signing out on the other server", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    const response = await fetch(`${childOrigin}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        origin: testOrigin,
        cookie: sam.cookie,
        "content-type": "application/json",
        [clientIpHeader]: nextAddress(),
      },
      body: "{}",
    });
    ok(response);
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("ending one other session", async () => {
    const sam = await member();
    await remembered(sam.second);
    const session = z
      .object({ session: z.object({ id: z.string() }) })
      .parse(
        await (
          await t.request("GET", "/get-session", { cookie: sam.second })
        ).json(),
      );
    ok(
      await t.request("POST", "/nimbus/revoke-session", {
        cookie: sam.cookie,
        body: { id: session.session.id },
      }),
    );
    expect(await nowOnBoth(sam.second)).toEqual([null, null]);
    expect(await nowOnBoth(sam.cookie)).toEqual(["user", "user"]);
  });

  test("signing out other browsers", async () => {
    const sam = await member();
    await remembered(sam.second);
    ok(
      await t.request("POST", "/revoke-other-sessions", {
        cookie: sam.cookie,
        body: {},
      }),
    );
    expect(await nowOnBoth(sam.second)).toEqual([null, null]);
    expect(await nowOnBoth(sam.cookie)).toEqual(["user", "user"]);
  });

  test("signing out everywhere", async () => {
    const sam = await member();
    await remembered(sam.second);
    ok(
      await t.request("POST", "/revoke-sessions", {
        cookie: sam.cookie,
        body: {},
      }),
    );
    expect(await nowOnBoth(sam.second)).toEqual([null, null]);
  });

  test("an administrator ending an account's sessions", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(await asAdmin("/admin/revoke-user-sessions", { userId: sam.id }));
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("disabling an account", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(await asAdmin("/admin/ban-user", { userId: sam.id }));
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("disabling an account by editing it", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(
      await asAdmin("/admin/update-user", {
        userId: sam.id,
        data: { banned: true },
      }),
    );
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("changing an account's role", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(await asAdmin("/admin/set-role", { userId: sam.id, role: "admin" }));
    expect(await nowOnBoth(sam.cookie)).toEqual(["admin", "admin"]);
    ok(await asAdmin("/admin/set-role", { userId: sam.id, role: "user" }));
    expect(await nowOnBoth(sam.cookie)).toEqual(["user", "user"]);
  });

  test("removing an account", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(await asAdmin("/admin/remove-user", { userId: sam.id }));
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("changing the password and signing out other browsers", async () => {
    const sam = await member();
    await remembered(sam.second);
    ok(
      await t.request("POST", "/change-password", {
        cookie: sam.cookie,
        body: {
          currentPassword: t.password,
          newPassword: "a brand new password",
          revokeOtherSessions: true,
        },
      }),
    );
    expect(await nowOnBoth(sam.second)).toEqual([null, null]);
  });

  test("resetting a forgotten password", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(
      await t.request("POST", "/request-password-reset", {
        body: { email: sam.email, redirectTo: "/reset-password" },
        ip: nextAddress(),
      }),
    );
    await Bun.sleep(10);
    const link = sent.at(-1)?.text.match(/https?:\/\/\S+/)?.[0];
    const token = z
      .string()
      .parse(link && new URL(link).pathname.split("/").at(-1));
    ok(
      await t.request("POST", "/reset-password", {
        body: { token, newPassword: "a brand new password" },
        ip: nextAddress(),
      }),
    );
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("an administrator resetting an account's sign-in methods", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    ok(await asAdmin("/nimbus/admin/reset-second-factors", { userId: sam.id }));
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });

  test("another program ending a session in the database", async () => {
    const sam = await member();
    await remembered(sam.cookie);
    const outside = openDatabase(databaseFile);
    outside.sqlite.run("DELETE FROM session WHERE user_id = ?", [sam.id]);
    outside.sqlite.close();
    expect(await nowOnBoth(sam.cookie)).toEqual([null, null]);
  });
});
