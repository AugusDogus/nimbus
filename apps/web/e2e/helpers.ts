import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import {
  expect,
  test as base,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Download,
  type Page,
} from "@playwright/test";
import type { UserPreferences } from "@nimbus/api/context";
import type { Permission } from "@nimbus/api/drive-store";
import type { AppRouter } from "@nimbus/api/routers";
import { TestLock } from "./test-lock";

export const port = process.env.NIMBUS_E2E_PORT ?? "3100";
export const origin = `http://localhost:${port}`;
export const adminEmail = "admin@nimbus.test";
export const password = "Nimbus-test-password-42";

/** Where the setup project keeps the first administrator's sign-in, which creates the others. */
const firstAdminState = "test-results/.auth/admin.json";

/**
 * The checks every browser test makes, signed in as the setup project leaves it: only for that
 * project, which creates the first administrator. Every other spec uses `test`.
 */
/** A client address of its own, as the trusted proxy forwards it, for sign-in limits. */
function clientAddress() {
  const id = randomUUID().replaceAll("-", "");
  return {
    "x-forwarded-for": `fd00:${id.slice(0, 4)}:${id.slice(4, 8)}:${id.slice(8, 12)}::1`,
  };
}

export const firstAdminTest = base.extend<{ browserErrors: void }>({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, provideHeaders) => {
    // Separate clients keep production login limits isolated between tests.
    await provideHeaders({ ...extraHTTPHeaders, ...clientAddress() });
  },
  browserErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      const violations: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // Every browser test also checks that the Content-Security-Policy blocks nothing.
      page.on("console", (message) => {
        if (message.text().includes("Content Security Policy"))
          violations.push(message.text());
      });
      await use();
      expect(errors, "Browser runtime errors").toEqual([]);
      expect(violations, "Content-Security-Policy violations").toEqual([]);
    },
    { auto: true },
  ],
});

/** The account a test runs as: an administrator of its own, created for that test alone. */
export type Account = {
  readonly email: string;
  readonly id: string;
  /** The name it shows, as on links it makes. */
  readonly name: string;
  /** The account's home folder, relative to the data root. */
  readonly home: string;
  /** Its sign-in, for a browser context or request context of the test's own. */
  readonly storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
};

/**
 * Every test signs in as a new administrator of its own: `page`, `context`, `request` and
 * contexts from `browser.newContext()` all start signed in as `account`. So no other test, in
 * any order, worker or repeat, changes its preferences, Starred, Recent, shares or home. What
 * administrators share (the drive root and everyone's trash) is not isolated this way: scope
 * assertions there to the test's own items, and never empty trash as an administrator.
 *
 * A test that changes what every account shares sets `runsAlone` (see `TestLock`).
 */
export const test = firstAdminTest.extend<{
  account: Account;
  runsAlone: boolean;
  testLock: void;
}>({
  /**
   * Runs the test with no other test beside it, in any worker: for one that changes a server
   * setting, or shares the folder that holds every home, which stops new accounts getting one.
   */
  runsAlone: [false, { option: true }],
  testLock: [
    async ({ runsAlone }, holdLock) => {
      const release = await TestLock.acquire(
        runsAlone ? "exclusive" : "shared",
      );
      try {
        await holdLock();
      } finally {
        await release();
      }
    },
    { auto: true },
  ],
  account: async ({ playwright, testLock }, provideAccount) => {
    void testLock;
    // From a client address of its own, so this sign-in counts toward no limit the test checks.
    const extraHTTPHeaders = clientAddress();
    const creator = await playwright.request.newContext({
      baseURL: origin,
      extraHTTPHeaders,
      storageState: firstAdminState,
    });
    const created = await createAccount(creator, "admin");
    await creator.dispose();
    const own = await playwright.request.newContext({
      baseURL: origin,
      extraHTTPHeaders,
    });
    const signedIn = await own.post("/api/auth/sign-in/email", {
      headers: { Origin: origin },
      data: { email: created.email, password },
    });
    expect(signedIn.ok()).toBe(true);
    const storageState = await own.storageState();
    await own.dispose();
    const { home } = await rpcAs(storageState.cookies).access.me.query();
    if (home === null)
      throw new Error(
        `The test's own administrator ${created.email} got no home folder. Something shares the folder that holds homes while tests create accounts; a test that does must set runsAlone. The e2e server log names what shares it.`,
      );
    await provideAccount({ ...created, home, storageState });
  },
  storageState: async ({ account }, provideState) => {
    await provideState(account.storageState);
  },
});

export async function login(page: Page, email = adminEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Account menu" }),
  ).toBeVisible();
}

export async function client(context: BrowserContext) {
  return rpcAs(await context.cookies(origin));
}

/**
 * Sorts the account's lists newest first, still grouped unless `listGrouping` says otherwise, so
 * what a test just made is at the top of a folder other tests fill too. The drive root is one:
 * every administrator's Files, and past 300 items a list draws only the rows near what is shown.
 */
export async function newestFirst(
  context: BrowserContext,
  listGrouping: UserPreferences["listGrouping"] = {},
) {
  await (
    await client(context)
  ).prefs.set.mutate({
    view: "list",
    sortField: "modified",
    sortDirection: "desc",
    groupLists: true,
    listGrouping,
  });
}

function rpcAs(cookies: readonly { name: string; value: string }[]) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${origin}/api/trpc`,
        headers: {
          cookie: cookies
            .map(({ name, value }) => `${name}=${value}`)
            .join("; "),
        },
      }),
    ],
  });
}

export async function action(
  page: Page,
  name: string,
  label: string,
  mobile: boolean,
) {
  await page
    .getByRole("button", { name: `Actions for ${name}`, exact: true })
    .click();
  await page
    .getByRole(mobile ? "button" : "menuitem", { name: label, exact: true })
    .click();
}

export async function navigate(page: Page, name: string, mobile: boolean) {
  if (mobile)
    await page
      .getByRole("button", { name: "Toggle Sidebar", exact: true })
      .click();
  await page
    .getByRole("navigation", { name: "Files", exact: true })
    .getByRole("link", { name, exact: true })
    .click();
  if (mobile) {
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("dialog", { name: "Sidebar", exact: true }),
    ).toBeHidden();
  }
}

export async function createFolder(page: Page, name: string, mobile: boolean) {
  await page
    .getByRole("button", {
      name: mobile ? "New file or folder" : "New",
      exact: true,
    })
    .click();
  await page
    .getByRole(mobile ? "button" : "menuitem", {
      name: "New folder",
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog", { name: "New folder", exact: true });
  await dialog.getByRole("textbox").fill(name);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
}

/**
 * Waits until the page offers New, as a person must before picking files: until it knows the
 * folder takes uploads, the file input ignores what it is given.
 */
export async function whenCanCreate(page: Page) {
  await expect(
    page
      .locator(
        ':is(button[aria-label="New"], button[aria-label="New file or folder"]):not([disabled], [aria-disabled="true"])',
      )
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
}

export async function upload(page: Page, name: string, body: string) {
  await whenCanCreate(page);
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(body) });
  await expect(
    page.locator(`[data-entry-name="${name}"]`).filter({ visible: true }),
  ).toBeVisible();
}

export async function downloadText(download: Download) {
  const file = await download.path();
  if (file === null)
    throw new Error("The browser did not save the requested download.");
  return readFile(file, "utf8");
}

/**
 * Signs a new member account in on its own page, after the administrator in `context` grants it
 * `grants`. Folders named in them must exist. Close the returned context when done. It signs in
 * without a destination, so it starts where any account does.
 */
export async function asMember(
  browser: Browser,
  context: BrowserContext,
  page: Page,
  isMobile: boolean,
  grants: { path: string; permission: Permission }[],
) {
  const { email, id } = await createAccount(context.request, "user");
  const rpc = await client(context);
  for (const { path, permission } of grants)
    await rpc.access.grant.mutate({
      path,
      subject: { type: "user", id },
      permission,
    });
  const memberContext = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: page.viewportSize(),
    isMobile,
    hasTouch: isMobile,
  });
  const member = await memberContext.newPage();
  await login(member, email);
  const { home } = await (await client(memberContext)).access.me.query();
  if (home === null) throw new Error(`${email} got no home folder.`);
  return { member, memberContext, email, home };
}

/** A new account, created by the administrator `request` is signed in as. */
async function createAccount(
  request: APIRequestContext,
  role: "user" | "admin",
) {
  const email = `${role === "admin" ? "admin" : "member"}-${randomUUID()}@nimbus.test`;
  const name = role === "admin" ? "Drive Admin" : "Folder Member";
  const created = await request.post("/api/auth/admin/create-user", {
    headers: { Origin: origin },
    data: { name, email, password, role },
  });
  expect(created.ok()).toBe(true);
  const body: unknown = await created.json();
  const id =
    typeof body === "object" &&
    body !== null &&
    "user" in body &&
    typeof body.user === "object" &&
    body.user !== null &&
    "id" in body.user &&
    typeof body.user.id === "string"
      ? body.user.id
      : null;
  if (!id)
    throw new Error(`Creating the account ${email} returned no user id.`);
  return { email, id, name };
}

/**
 * Chooses a folder's list or grid view: from the row's toggle, or on a phone, where the folder's
 * own Split takes the toggle's place, from the sort and filter drawer.
 */
export async function chooseView(
  page: Page,
  view: "List view" | "Grid view",
  mobile: boolean,
) {
  if (!mobile) {
    await page.getByRole("button", { name: view, exact: true }).click();
    return;
  }
  await page
    .getByRole("button", { name: "Sort and filter options", exact: true })
    .click();
  const drawer = page.getByRole("dialog", { name: "Sort & filter" });
  await drawer.getByRole("button", { name: view, exact: true }).click();
  await expect(drawer).toBeHidden();
}

/** Records, across in-app navigation, each item highlighted as just arrived. */
export async function watchArrivals(page: Page) {
  await page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { arrivedNames: seen });
    const note = () => {
      for (const row of document.querySelectorAll(
        "[data-arrived][data-entry-name]",
      ))
        seen.add(row.getAttribute("data-entry-name") ?? "");
    };
    new MutationObserver(note).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-arrived"],
    });
  });
}

const arrived = (page: Page) =>
  page.evaluate(() =>
    "arrivedNames" in window && window.arrivedNames instanceof Set
      ? [...window.arrivedNames].map(String)
      : [],
  );

/**
 * `name` was highlighted as just arrived (see `watchArrivals`). The highlight may start a frame
 * after its row shows, once the listing has scrolled to it.
 */
export const expectArrived = (page: Page, name: string) =>
  expect.poll(() => arrived(page)).toContain(name);
