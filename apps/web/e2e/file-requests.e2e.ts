import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { z } from "zod";
import { action, client, newestFirst, origin, test } from "./helpers";
import { FileListing } from "@nimbus/api/file-listing";

test("file requests accept anonymous uploads into one folder without exposing it", async ({
  page,
  context,
  browser,
  isMobile,
}, testInfo) => {
  const folder = `inbox-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  await rpc.files.createFolder.mutate({ path: folder, name: "private" });

  // Its own items in the drive root, which other tests fill too, are listed first.
  await newestFirst(context);
  await page.goto("/");
  await action(page, folder, "Share", isMobile);
  const sharing = page.getByRole("dialog", {
    name: `Share ${folder}`,
    exact: true,
  });
  await sharing.getByRole("button", { name: "New link", exact: true }).click();
  await sharing.getByRole("button", { name: "Upload", exact: true }).click();
  await sharing
    .getByLabel("Note for uploaders", { exact: true })
    .fill("Send your signed forms here.");
  await sharing.getByRole("switch", { name: "Password", exact: true }).click();
  await sharing
    .getByLabel("New password", { exact: true })
    .fill("upload-password-42");
  // Each limit's field shows its largest value whole, on a phone too.
  for (const label of ["Files", "Each, MB", "Total, MB"]) {
    const field = sharing.getByLabel(label, { exact: true });
    await field.fill("100000");
    expect(
      await field.evaluate((input) => input.scrollWidth <= input.clientWidth),
    ).toBe(true);
    await field.fill("");
  }
  await sharing.getByLabel("Files", { exact: true }).fill("2");
  await sharing
    .getByRole("button", { name: "Create and copy", exact: true })
    .click();
  const row = sharing
    .getByRole("list", { name: "Links", exact: true })
    .getByRole("listitem")
    .filter({ hasText: "Upload only" });
  await expect(row).toContainText("Password");
  await expect(row).toContainText("Max 2 files");
  const token =
    (await rpc.fileRequests.list.query()).find(
      (request) => request.path === folder,
    )?.token ?? "";
  const link = `${origin}/r/${token}`;
  await sharing.getByRole("button", { name: "Done", exact: true }).click();
  await expect(sharing).toBeHidden();

  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: page.viewportSize(),
  });
  try {
    const visitor = await anonymous.newPage();
    await visitor.goto(link);
    await expect(
      visitor.getByRole("heading", { name: "Protected upload link" }),
    ).toBeVisible();
    await visitor
      .getByLabel("Password", { exact: true })
      .fill("upload-password-42");
    await visitor.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(
      visitor.getByRole("heading", { name: `Upload files to ${folder}` }),
    ).toBeVisible();
    await expect(
      visitor.getByText("Send your signed forms here."),
    ).toBeVisible();
    await expect(visitor.getByText("private")).toHaveCount(0);
    // Only the limits the owner set: a number of files, no size.
    await expect(
      visitor.getByText("2 more files accepted", { exact: true }),
    ).toBeVisible();
    await expect(visitor.getByText(/per file/)).toHaveCount(0);
    const files = visitor.getByLabel("Files to upload");
    await files.setInputFiles({
      name: "form.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("first form"),
    });
    await expect(visitor.getByRole("img", { name: "Uploaded" })).toHaveCount(1);
    await files.setInputFiles({
      name: "form.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("second form"),
    });
    await expect(visitor.getByRole("img", { name: "Uploaded" })).toHaveCount(2);
    await expect(visitor.getByRole("status")).toHaveText(
      `Sent 2 files to ${folder}.`,
    );
    await files.setInputFiles({
      name: "extra.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("too many"),
    });
    await expect(
      visitor
        .getByRole("alert")
        .filter({ hasText: "received all the files it accepts" }),
    ).toBeVisible();
    await visitor.screenshot({
      path: testInfo.outputPath("file-request.png"),
      fullPage: true,
    });

    // Uploaders hold no read access: no listing in details, no download route.
    const details = await anonymous.request.get(`/api/file-request/${token}`);
    expect(
      Object.keys(
        z.record(z.string(), z.unknown()).parse(await details.json()),
      ).sort(),
    ).toEqual([
      "expiresAt",
      "folder",
      "maxFileBytes",
      "note",
      "remainingFiles",
    ]);
    expect((await anonymous.request.get(`/api/share/${token}`)).status()).toBe(
      404,
    );
    // Without the unlock cookie nothing can be created.
    const outsider = await browser.newContext({
      storageState: { cookies: [], origins: [] },
    });
    const create = await outsider.request.post("/api/file-request/upload", {
      headers: {
        "Tus-Resumable": "1.0.0",
        "Upload-Length": "4",
        "Upload-Metadata": `filename ${Buffer.from("x.txt").toString("base64")},request ${Buffer.from(token).toString("base64")}`,
      },
    });
    expect(create.status()).toBe(401);
    await outsider.close();

    const received = FileListing.entries(
      await rpc.files.list.query({ path: folder }),
    )
      .map((entry) => entry.name)
      .sort();
    expect(received).toEqual(["form (1).txt", "form.txt", "private"]);

    await page.goto("/shared?tab=requests");
    const record = page
      .getByRole("listitem")
      .filter({ has: page.locator(`a[href="/r/${token}"]`) });
    await expect(record).toContainText("2 of 2 files");
    // Each button names the folder the request is for.
    for (const name of [
      `Copy link for ${folder}`,
      `Edit request for ${folder}`,
    ])
      await expect(
        record.getByRole("button", { name, exact: true }),
      ).toBeVisible();
    await record
      .getByRole("button", {
        name: `Revoke request for ${folder}`,
        exact: true,
      })
      .click();
    const confirm = page.getByRole("alertdialog", {
      name: "Revoke this upload link?",
    });
    await confirm.getByRole("button", { name: "Revoke link" }).click();
    // The open dialog hides the list from the accessibility tree, so wait for it to close,
    // which happens once the server has revoked the link.
    await expect(confirm).toBeHidden();
    await expect(record).toHaveCount(0);
    await visitor.reload();
    await expect(
      visitor.getByRole("heading", { name: "Upload link unavailable" }),
    ).toBeVisible();
  } finally {
    await anonymous.close();
  }
});

test("file request links follow their folder through moves, trash and restore", async ({
  context,
  browser,
}) => {
  const folder = `moving-${randomUUID()}`;
  const parent = `parent-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  await rpc.files.createFolder.mutate({ name: parent });
  const { token } = await rpc.fileRequests.create.mutate({
    path: folder,
    note: "",
    expiresAt: null,
    maxFileBytes: null,
    maxFiles: null,
    maxTotalBytes: null,
  });
  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const details = () => anonymous.request.get(`/api/file-request/${token}`);
    await rpc.files.move.mutate({
      sourcePath: folder,
      destinationPath: parent,
    });
    expect(await (await details()).json()).toMatchObject({ folder });
    expect(
      (await rpc.fileRequests.list.query()).find(
        (request) => request.token === token,
      )?.path,
    ).toBe(`${parent}/${folder}`);
    await rpc.files.delete.mutate({ path: parent });
    expect((await details()).status()).toBe(404);
    const trashed = (await rpc.trash.list.query()).find(
      (item) => item.path === parent,
    );
    if (!trashed) throw new Error(`Expected ${parent} in trash.`);
    await rpc.trash.restore.mutate({ id: trashed.id });
    expect(await (await details()).json()).toMatchObject({ folder });
  } finally {
    await anonymous.close();
  }
});

test("the upload list stays when the link's details cannot be refreshed", async ({
  context,
  browser,
}) => {
  const folder = `inbox-refresh-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const { token } = await rpc.fileRequests.create.mutate({
    path: folder,
    note: "",
    expiresAt: null,
    maxFileBytes: null,
    maxFiles: null,
    maxTotalBytes: null,
  });
  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const visitor = await anonymous.newPage();
    await visitor.goto(`/r/${token}`);
    const files = visitor.getByLabel("Files to upload");
    await files.setInputFiles({
      name: "first.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("first"),
    });
    await expect(visitor.getByRole("img", { name: "Uploaded" })).toHaveCount(1);
    // A proxy error page instead of the details, when the page refreshes them after uploading.
    await visitor.route(
      (url) => url.pathname === `/api/file-request/${token}`,
      (route) =>
        route.fulfill({ status: 502, body: "<html>Bad gateway</html>" }),
    );
    const refreshed = visitor.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/file-request/${token}`,
    );
    await files.setInputFiles({
      name: "second.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("second"),
    });
    await refreshed;
    await expect(visitor.getByRole("img", { name: "Uploaded" })).toHaveCount(2);
    await expect(
      visitor.getByRole("heading", { name: `Upload files to ${folder}` }),
    ).toBeVisible();
    await expect(
      visitor.getByRole("alert").filter({ hasText: "could not be refreshed" }),
    ).toBeVisible();
  } finally {
    await anonymous.close();
  }
});

test("a file refused because too many were sent at once is sent again on its own", async ({
  context,
  browser,
}) => {
  const folder = `inbox-busy-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const { token } = await rpc.fileRequests.create.mutate({
    path: folder,
    note: "",
    expiresAt: null,
    maxFileBytes: null,
    maxFiles: null,
    maxTotalBytes: null,
  });
  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const visitor = await anonymous.newPage();
    let refused = 0;
    await visitor.route(
      (url) => url.pathname === "/api/file-request/upload",
      async (route) => {
        if (route.request().method() !== "POST" || refused > 0)
          return route.continue();
        refused++;
        return route.fulfill({
          status: 429,
          body: "Too many uploads right now. Try again in 3 seconds.",
        });
      },
    );
    await visitor.goto(`/r/${token}`);
    await visitor.getByLabel("Files to upload").setInputFiles({
      name: "photo.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("photo"),
    });
    await expect(visitor.getByRole("img", { name: "Uploaded" })).toHaveCount(1);
    expect(refused).toBe(1);
  } finally {
    await anonymous.close();
  }
});
