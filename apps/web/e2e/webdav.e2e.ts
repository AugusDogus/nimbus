import { randomUUID } from "node:crypto";
import { readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "@playwright/test";
import { z } from "zod";
import { test } from "./helpers";
import { client, origin, password, port } from "./helpers";

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  return z
    .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
    .parse(manifest).dataRoot;
}

test("a delayed create dialog cannot reopen over a later revoke action", async ({
  page,
  context,
}) => {
  const rpc = await client(context);
  await rpc.appPasswords.create.mutate({ name: "Laptop" });
  const chunk = /\/create-password-dialog[-.]/;
  const release = Promise.withResolvers<void>();
  await page.route(chunk, async (route) => {
    await release.promise;
    await route.continue();
  });
  await page.goto("/settings/webdav");
  const revoke = page.getByRole("button", { name: "Revoke Laptop" });
  await expect(revoke).toBeVisible();
  const loading = page.waitForRequest(chunk);
  await page.getByRole("button", { name: "Create password" }).click();
  const request = await loading;
  await revoke.click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toBeVisible();
  const loaded = page.waitForEvent("requestfinished", (r) => r === request);
  release.resolve();
  await loaded;
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(revoke).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("WebDAV app passwords support file operations and stop working after revocation", async ({
  account,
  page,
  context,
  request,
}, testInfo) => {
  const folder = `dav-${randomUUID()}`;
  const device = `Laptop ${randomUUID()}`;
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/settings/webdav");
  await expect(
    page.getByRole("textbox", { name: "Server address", exact: true }),
  ).toHaveValue(`${origin}/dav/`);
  await expect(
    page.getByRole("textbox", { name: "Username", exact: true }),
  ).toHaveValue(account.email);
  await page
    .getByRole("button", { name: "Copy server address", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Server address copied" }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `${origin}/dav/`,
  );
  await page
    .getByRole("button", { name: "Create password", exact: true })
    .click();
  await page.getByLabel("Device name").fill(device);
  await page
    .getByRole("dialog", { name: "Create app password", exact: true })
    .getByRole("button", { name: "Create password", exact: true })
    .click();
  const token = page.getByRole("textbox", {
    name: "App password",
    exact: true,
  });
  await expect(token).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(token).toBeVisible();
  const headers = {
    Authorization: `Basic ${Buffer.from(`${account.email}:${await token.inputValue()}`).toString("base64")}`,
  };
  await page.getByRole("button", { name: "I’ve saved it" }).click();
  expect((await request.get("/dav/alpha.txt")).status()).toBe(401);
  expect(
    (
      await request.fetch(`/dav/${folder}`, { method: "MKCOL", headers })
    ).status(),
  ).toBe(201);
  const original = `/dav/${folder}/note.txt`;
  expect(
    (
      await request.put(original, { headers, data: "Created through WebDAV" })
    ).status(),
  ).toBe(201);
  const get = await request.get(original, { headers });
  expect(get.status()).toBe(200);
  expect(await get.text()).toBe("Created through WebDAV");
  expect(
    (
      await request.put(original, {
        headers: { ...headers, "If-Match": '"stale-version"' },
        data: "Stale edit",
      })
    ).status(),
  ).toBe(412);
  const range = await request.get(original, {
    headers: { ...headers, Range: "bytes=0-6" },
  });
  expect(range.status()).toBe(206);
  expect(await range.text()).toBe("Created");
  const propfind = await request.fetch(`/dav/${folder}/`, {
    method: "PROPFIND",
    headers: { ...headers, Depth: "1" },
  });
  expect(propfind.status()).toBe(207);
  expect(await propfind.text()).toContain("note.txt");
  const renamed = `/dav/${folder}/renamed.txt`;
  expect(
    (
      await request.fetch(original, {
        method: "MOVE",
        headers: { ...headers, Destination: `${origin}${renamed}` },
      })
    ).status(),
  ).toBe(201);
  expect((await request.get(original, { headers })).status()).toBe(404);
  expect((await request.get(renamed, { headers })).status()).toBe(200);
  // Without a body, LOCK refreshes an existing lock named in the If header (RFC 4918, section 9.10.2).
  expect(
    (await request.fetch(renamed, { method: "LOCK", headers })).status(),
  ).toBe(412);
  const lock = await request.fetch(renamed, {
    method: "LOCK",
    headers: {
      ...headers,
      "Content-Type": "application/xml",
      Timeout: "Second-600",
    },
    data: '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>e2e</D:owner></D:lockinfo>',
  });
  expect(lock.status()).toBe(200);
  expect(await lock.text()).toContain("Second-600");
  expect(
    (
      await request.put(renamed, {
        headers,
        data: "Must not overwrite a locked file",
      })
    ).status(),
  ).toBe(423);
  const lockToken = lock.headers()["lock-token"];
  if (!lockToken) throw new Error("WebDAV LOCK did not return a lock token.");
  const rpc = await client(context);
  await expect(
    rpc.files.rename.mutate({
      path: `${folder}/renamed.txt`,
      newName: "locked-rename.txt",
    }),
  ).rejects.toMatchObject({ data: { code: "CONFLICT" } });
  await expect(
    rpc.files.delete.mutate({ path: `${folder}/renamed.txt` }),
  ).rejects.toMatchObject({ data: { code: "CONFLICT" } });
  expect(
    (
      await request.put(renamed, {
        headers: { ...headers, If: `(${lockToken})` },
        data: "Saved with the lock token",
      })
    ).status(),
  ).toBe(204);
  expect(
    (
      await request.fetch(renamed, {
        method: "LOCK",
        headers: { ...headers, If: `(${lockToken})`, Timeout: "Second-120" },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await request.fetch(renamed, {
        method: "UNLOCK",
        headers: { ...headers, "Lock-Token": lockToken },
      })
    ).status(),
  ).toBe(204);
  expect((await request.delete(renamed, { headers })).status()).toBe(204);
  expect((await request.get(renamed, { headers })).status()).toBe(404);
  const deviceRow = page
    .getByRole("list", { name: "App passwords", exact: true })
    .getByRole("listitem")
    .filter({ hasText: device });
  // The button names the password it revokes.
  await deviceRow
    .getByRole("button", { name: `Revoke ${device}`, exact: true })
    .click();
  expect(
    await page
      .getByRole("alertdialog")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
  await page
    .getByRole("alertdialog", { name: "Revoke app password?" })
    .getByRole("button", { name: "Revoke", exact: true })
    .click();
  await expect(
    page.getByRole("alertdialog", { name: "Revoke app password?" }),
  ).toBeHidden();
  await expect(deviceRow).toHaveCount(0);
  expect((await request.get("/dav/alpha.txt", { headers })).status()).toBe(401);
  await page.evaluate(async () => {
    window.scrollTo(0, 0);
    document
      .querySelectorAll('[role="dialog"]')
      .forEach((dialog) => dialog.scrollTo(0, 0));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.screenshot({
    path: testInfo.outputPath("settings.png"),
    fullPage: true,
  });
});

test("WebDAV MKCOL and LOCK never revive the public links of content removed outside Nimbus", async ({
  account,
  context,
  request,
}) => {
  const rpc = await client(context);
  const { token } = await rpc.appPasswords.create.mutate({
    name: `Vacant ${randomUUID()}`,
  });
  const headers = {
    Authorization: `Basic ${Buffer.from(`${account.email}:${token}`).toString("base64")}`,
  };
  const folder = `vacant-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await rpc.files.createFolder.mutate({ path: folder, name: "old" });
  const linked = await rpc.shares.create.mutate({
    path: `${folder}/old`,
    expiresAt: null,
  });
  const lockedName = `${folder}/locked.txt`;
  expect(
    (
      await request.put(`/dav/${lockedName}`, { headers, data: "shared" })
    ).status(),
  ).toBe(201);
  const lockedLink = await rpc.shares.create.mutate({
    path: lockedName,
    expiresAt: null,
  });
  // Another program, such as an SMB client, deletes both.
  const root = await dataRoot();
  await rm(path.join(root, folder, "old"), { recursive: true });
  await rm(path.join(root, lockedName));

  expect(
    (
      await request.fetch(`/dav/${folder}/old`, { method: "MKCOL", headers })
    ).status(),
  ).toBe(201);
  const locked = await request.fetch(`/dav/${lockedName}`, {
    method: "LOCK",
    headers: { ...headers, "Content-Type": "application/xml" },
    data: '<?xml version="1.0"?><d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>',
  });
  // Released at once: locks count against the account's limit for later tests.
  expect(
    (
      await request.fetch(`/dav/${lockedName}`, {
        method: "UNLOCK",
        headers: {
          ...headers,
          "Lock-Token": locked.headers()["lock-token"] ?? "",
        },
      })
    ).status(),
  ).toBe(204);
  expect(locked.status()).toBe(201);
  const live = (await rpc.shares.list.query()).map((share) =>
    share.kind === "managed" ? share.token : share.id,
  );
  expect(live).not.toContain(linked.token);
  expect(live).not.toContain(lockedLink.token);
});

test("WebDAV refuses a path someone cannot see the same way whether it is missing or a symbolic link", async ({
  context,
  request,
}) => {
  const rpc = await client(context);
  const folder = `private-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await symlink("/etc", path.join(await dataRoot(), folder, "link"));
  const email = `dav-member-${randomUUID().slice(0, 8)}@nimbus.test`;
  expect(
    (
      await request.post("/api/auth/admin/create-user", {
        headers: { Origin: origin },
        data: { name: "Member", email, password, role: "user" },
      })
    ).ok(),
  ).toBe(true);
  // A separate client address keeps this sign-in clear of other tests' limits.
  const id = randomUUID().replaceAll("-", "");
  const member = {
    Origin: origin,
    "Content-Type": "application/json",
    "X-Forwarded-For": `fd00:${id.slice(0, 4)}:${id.slice(4, 8)}::2`,
  };
  const signedIn = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: member,
    body: JSON.stringify({ email, password }),
  });
  expect(signedIn.ok).toBe(true);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const created = await fetch(`${origin}/api/trpc/appPasswords.create`, {
    method: "POST",
    headers: { ...member, Cookie: cookie },
    body: JSON.stringify({ name: "Probe" }),
  });
  const token = /"token":"([A-Za-z0-9_-]+)"/.exec(await created.text())?.[1];
  if (!token) throw new Error("Creating the member's app password failed.");
  const headers = {
    Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
  };
  const answers = async (name: string) =>
    Promise.all(
      (["GET", "PROPFIND", "PUT", "DELETE"] as const).map(async (method) => {
        const response = await request.fetch(`/dav/${folder}/${name}`, {
          method,
          headers,
          data: method === "PUT" ? "probe" : undefined,
        });
        return `${method} ${response.status()} ${await response.text()}`;
      }),
    );
  expect(await answers("link")).toEqual(await answers("missing"));
  expect(await answers("link/passwd")).toEqual(await answers("missing"));
});
