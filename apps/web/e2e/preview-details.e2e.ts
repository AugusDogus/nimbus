import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { asMember, client, port, test } from "./helpers";

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  return z
    .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
    .parse(manifest).dataRoot;
}

/** Open a file's preview from its folder, then its details: the panel, or on a phone the sheet. */
async function openDetails(page: Page, name: string, mobile: boolean) {
  await page
    .locator(`[data-entry-name="${name}"]`)
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name, exact: true });
  await expect(preview).toBeVisible();
  const details = preview.getByRole("complementary", { name: "File details" });
  if (mobile) {
    if (
      (await preview.getByRole("button", { name: "Fewer details" }).count()) ===
      0
    )
      await preview.getByRole("button", { name: "More details" }).click();
  } else if (
    (await preview
      .getByRole("button", { name: "Details panel" })
      .getAttribute("aria-pressed")) !== "true"
  )
    await page.keyboard.press("i");
  await expect(details.getByRole("button", { name: "Sharing" })).toBeVisible();
  return { preview, details };
}

test("someone who cannot manage sharing sees their own access, not who else has it or the links", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  const rpc = await client(context);
  const folder = `team-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await writeFile(path.join(await dataRoot(), folder, "plan.txt"), "plan");
  await rpc.shares.create.mutate({
    path: `${folder}/plan.txt`,
    expiresAt: null,
    mode: "view",
  });
  const { member, memberContext } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [{ path: folder, permission: "read" }],
  );
  try {
    await member.goto(`/browse/${folder}`);
    const { details } = await openDetails(member, "plan.txt", isMobile);
    const sharing = details.getByRole("region", { name: "Sharing" });
    await expect(sharing.getByText("Can view")).toBeVisible();
    await expect(sharing.getByText(/link/i)).toHaveCount(0);
    await expect(
      details.getByRole("button", { name: "Manage sharing" }),
    ).toHaveCount(0);
  } finally {
    await memberContext.close();
  }

  // The owner, who made the link, sees it with a copy button.
  await page.goto(`/browse/${folder}`);
  const { details } = await openDetails(page, "plan.txt", isMobile);
  const sharing = details.getByRole("region", { name: "Sharing" });
  await expect(sharing.getByText("View-only link")).toBeVisible();
  await expect(
    sharing.getByRole("button", { name: "Copy view-only link" }),
  ).toBeVisible();
});
