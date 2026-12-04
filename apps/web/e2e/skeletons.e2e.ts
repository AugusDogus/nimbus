import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { asMember, client, origin, port, test } from "./helpers";

// Every loading state takes the boxes of what replaces it, so nothing moves when content
// arrives. Each check holds a response back, records where the placeholder's parts are, lets the
// response through and records where the page's own parts are. Parts are paired by their
// `data-shape`, and entries by their order.

type Box = { x: number; y: number; width: number; height: number };
type Shapes = Record<string, Box>;

/** The boxes of every visible part, by name: the first of each name, entries numbered. */
function boxes(): Shapes {
  const shapes: Record<
    string,
    { x: number; y: number; width: number; height: number }
  > = {};
  const visible = (element: Element) => {
    const box = element.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      getComputedStyle(element).visibility !== "hidden"
    );
  };
  const put = (name: string, element: Element) => {
    if (name in shapes || !visible(element)) return;
    const { x, y, width, height } = element.getBoundingClientRect();
    shapes[name] = { x, y, width, height };
  };
  const root = document.querySelector("[data-skeleton]") ?? document;
  for (const element of root.querySelectorAll("[data-shape]"))
    put(element.getAttribute("data-shape") ?? "", element);
  // A page's title is the first heading on its card: a settings page's, or a files page's.
  const title = root.querySelector(
    '[data-slot="page-card"] h1, [data-slot="folder-card"] h1',
  );
  if (title) put("page-title", title);
  const entries = [
    ...root.querySelectorAll("[data-entry-placeholder], [data-entry-row]"),
  ]
    .filter(visible)
    .sort((a, b) => {
      const one = a.getBoundingClientRect();
      const other = b.getBoundingClientRect();
      return one.y - other.y || one.x - other.x;
    });
  entries.forEach((entry, index) => put(`entry-${index}`, entry));
  [...root.querySelectorAll("[data-trash-placeholder], [data-trash-item]")]
    .filter(visible)
    .forEach((item, index) => put(`trash-${index}`, item));
  return shapes;
}

/** Parts more than a pixel from where the page puts them, or on one side only. */
function offsets(placeholder: Shapes, loaded: Shapes) {
  const off: string[] = [];
  for (const [name, box] of Object.entries(loaded)) {
    const held = placeholder[name];
    // Placeholders stand in for as many items as fit; more may come, below them.
    if (!held && /^(entry|trash)-/.test(name)) continue;
    if (!held) {
      off.push(`${name}: only on the loaded page`);
      continue;
    }
    const deltas = (["x", "y", "width", "height"] as const)
      .map((key) => [key, held[key] - box[key]] as const)
      .filter(([, delta]) => Math.abs(delta) > 1);
    if (deltas.length > 0)
      off.push(
        `${name}: ${deltas.map(([key, delta]) => `${key} ${delta > 0 ? "+" : ""}${delta.toFixed(1)}`).join(", ")}`,
      );
  }
  // There may also be fewer, or none; and a listing with none has no group title or column
  // titles to head it.
  const empty = !Object.keys(loaded).some((name) => /^entry-/.test(name));
  for (const name of Object.keys(placeholder))
    if (
      !(name in loaded) &&
      !/^(entry|trash)-/.test(name) &&
      !(empty && (name === "section-title" || name === "columns"))
    )
      off.push(`${name}: only on the placeholder`);
  return off;
}

const widths = (isMobile: boolean) =>
  isMobile ? [390] : [1680, 1280, 1024, 768, 390];
const height = (width: number) => (width > 600 ? 1000 : 844);

/** The shapes at each width, resizing the page in turn. */
async function shapesAt(page: Page, at: readonly number[]) {
  const shapes: Record<number, Shapes> = {};
  for (const width of at) {
    await page.setViewportSize({ width, height: height(width) });
    // A resize can start the sidebar's own motion, such as its rail giving way to the drawer:
    // measure once the parts hold still from one frame to the next. A transition, such as the
    // inset's margin returning past the drawer's width, can hold its first value for more than
    // a frame before it starts, so each frame also waits for the transitions under way to end.
    let last = "";
    for (let frame = 0; frame < 120; frame++) {
      await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        await Promise.allSettled(
          document
            .getAnimations()
            .filter((animation) => animation instanceof CSSTransition)
            .map((transition) => transition.finished),
        );
      });
      const now = await page.evaluate(boxes);
      const text = JSON.stringify(now);
      shapes[width] = now;
      if (text === last) break;
      last = text;
    }
  }
  return shapes;
}

/** Lets the requests `matches` picks through only once released. */
async function holdBack(
  page: Page,
  matches: (url: URL) => boolean,
): Promise<() => void> {
  const released = Promise.withResolvers<void>();
  await page.route(matches, async (route) => {
    await released.promise;
    await route.fallback();
  });
  return () => released.resolve();
}

function expectInPlace(
  placeholder: Record<number, Shapes>,
  loaded: Record<number, Shapes>,
) {
  const off = Object.keys(loaded).flatMap((width) =>
    offsets(placeholder[Number(width)] ?? {}, loaded[Number(width)] ?? {}).map(
      (line) => `${width} px wide: ${line}`,
    ),
  );
  expect(off, "Parts that move when the page replaces its skeleton").toEqual(
    [],
  );
}

/** A new folder at the drive's root holding eight folders, which list in one section. */
async function folderOfEight(page: Page) {
  const rpc = await client(page.context());
  const name = `skeleton-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name });
  for (let index = 0; index < 8; index++)
    await rpc.files.createFolder.mutate({
      path: name,
      name: `Folder ${index}`,
    });
  return { rpc, name };
}

/** Where the e2e server keeps the drive, to fill folders without a request per item. */
async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("dataRoot" in manifest) ||
    typeof manifest.dataRoot !== "string"
  )
    throw new Error(
      `The e2e server on port ${port} wrote no data root to its manifest; restart it with scripts/e2e-server.ts.`,
    );
  return manifest.dataRoot;
}

/**
 * What a folder grouped by type holds: folders and files both, which it titles as two groups,
 * or one type only, which it leaves untitled.
 */
const contents = ["both", "folders", "files"] as const;
type Contents = (typeof contents)[number];

/**
 * A new folder at the drive's root holding `holds`. With both types it holds more folders than
 * any placeholder shows, so its second group's title falls below every placeholder entry: the
 * placeholder holds the first title's place, and the files' title comes after it.
 */
async function folderHolding(page: Page, holds: Contents) {
  const rpc = await client(page.context());
  const name = `skeleton-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name });
  const root = path.join(await dataRoot(), name);
  const folders = { both: 20, folders: 8, files: 0 }[holds];
  const files = { both: 2, folders: 0, files: 8 }[holds];
  for (let index = 0; index < folders; index++)
    await mkdir(path.join(root, `Folder ${String(index).padStart(2, "0")}`));
  for (let index = 0; index < files; index++)
    await writeFile(path.join(root, `Notes ${index}.txt`), "notes");
  return { rpc, name };
}

/** Checks the page the server sends at `path` against the app that replaces it. */
async function checkServedSkeleton(
  page: Page,
  path: string,
  at: readonly number[],
  loaded: (page: Page) => Promise<void>,
) {
  await page.setViewportSize({ width: at[0] ?? 1280, height: 1000 });
  const release = await holdBack(
    page,
    (url) =>
      url.pathname.startsWith("/assets/index-") && url.pathname.endsWith(".js"),
  );
  // A built page carries the styles its skeleton needs and loads the rest after it: the skeleton
  // draws the same before and after they arrive.
  const built = process.env.CI === "true";
  const releaseStyles = built
    ? await holdBack(
        page,
        (url) =>
          url.pathname.startsWith("/assets/") && url.pathname.endsWith(".css"),
      )
    : () => {};
  await page.goto(path, { waitUntil: "commit" });
  await page.locator("[data-skeleton]").waitFor();
  if (built) {
    const inline = await shapesAt(page, at);
    releaseStyles();
    await page.waitForFunction(() =>
      [...document.styleSheets].some((sheet) =>
        sheet.href?.includes("/assets/"),
      ),
    );
    expectInPlace(inline, await shapesAt(page, at));
  }
  const placeholder = await shapesAt(page, at);
  release();
  await expect(page.locator("[data-skeleton]")).toHaveCount(0);
  await loaded(page);
  expectInPlace(placeholder, await shapesAt(page, at));
  return placeholder;
}

/** Goes to `href` as the app's own links do, without loading the page again. */
const goInApp = (page: Page, href: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, href);

/**
 * The shapes of the folder at `href` while its listing loads in the app, after a page without a
 * listing, and once it has loaded.
 */
async function loadInApp(page: Page, href: string, at: readonly number[]) {
  await page.setViewportSize({ width: at[0] ?? 1280, height: 1000 });
  await page.goto("/trash");
  await expect(page.locator("main h1")).toBeVisible();
  const release = await holdBack(page, (url) =>
    url.pathname.includes("files.list"),
  );
  await goInApp(page, href);
  await expect(page.locator("[data-entry-skeleton]")).toBeVisible();
  const placeholder = await shapesAt(page, at);
  // Where the listing's first row is as it is put on the page.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const tops = [...document.querySelectorAll("[data-entry-row]")].map(
        (row) => row.getBoundingClientRect().y,
      );
      if (tops.length === 0) return;
      observer.disconnect();
      Object.assign(window, { firstRowY: Math.min(...tops) });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  release();
  await expect(page.locator("[data-entry-skeleton]")).toHaveCount(0);
  await listed(page);
  const first = await page.evaluate(() =>
    "firstRowY" in window && typeof window.firstRowY === "number"
      ? window.firstRowY
      : null,
  );
  return { placeholder, first, loaded: await shapesAt(page, at) };
}

/** New on every files page: in the sidebar, or floating where the sidebar is a drawer. */
function expectNewDrawn(placeholder: Record<number, Shapes>) {
  const missing = Object.entries(placeholder)
    .filter(([, shapes]) => !shapes.new && !shapes["new-floating"])
    .map(([width]) => `${width} px wide`);
  expect(missing, "Skeletons without New").toEqual([]);
}

const listed = (page: Page) =>
  expect(page.locator("[data-entry-row]").first()).toBeVisible();
// The storage summary arrives after the page, in the shape it held.
const settled = (page: Page) =>
  expect(page.locator('[data-shape="storage"][aria-busy]')).toHaveCount(0);

test.describe("skeletons", () => {
  let restore: (() => Promise<unknown>) | undefined;
  test.afterEach(async () => {
    await restore?.();
    restore = undefined;
  });

  for (const view of ["list", "grid"] as const)
    test(`a folder's served skeleton in ${view} view is where the folder will be`, async ({
      page,
      isMobile,
    }) => {
      const { rpc, name } = await folderOfEight(page);
      const prefs = await rpc.prefs.get.query();
      restore = () => rpc.prefs.set.mutate(prefs);
      await rpc.prefs.set.mutate({ ...prefs, view });
      await checkServedSkeleton(
        page,
        `/browse/${name}`,
        widths(isMobile),
        async (loaded) => {
          await listed(loaded);
          await settled(loaded);
        },
      );
    });

  // Grouped by type, as folders are by default: the placeholder titles its first group only
  // where the folder holds both types, as the listing does.
  for (const holds of contents)
    test(`a grouped folder's served skeleton holding ${holds === "both" ? "folders and files" : `${holds} only`} is where the folder will be`, async ({
      page,
      isMobile,
    }) => {
      const { rpc, name } = await folderHolding(page, holds);
      const prefs = await rpc.prefs.get.query();
      restore = () => rpc.prefs.set.mutate(prefs);
      await rpc.prefs.set.mutate({
        ...prefs,
        view: "list",
        listGrouping: { files: "group" },
      });
      const placeholder = await checkServedSkeleton(
        page,
        `/browse/${name}`,
        widths(isMobile),
        async (loaded) => {
          await listed(loaded);
          await settled(loaded);
        },
      );
      const titled = Object.values(placeholder).every(
        (shapes) => "section-title" in shapes,
      );
      expect(titled, "The placeholder's group title").toBe(holds === "both");
    });

  test("a folder's served skeleton keeps a closed sidebar closed", async ({
    page,
    context,
    isMobile,
  }) => {
    test.skip(isMobile, "Phones keep the sidebar in a drawer.");
    const { name } = await folderOfEight(page);
    await context.addCookies([
      {
        name: "sidebar_state",
        value: "false",
        url: origin,
      },
    ]);
    await checkServedSkeleton(
      page,
      `/browse/${name}`,
      [1680, 1024],
      async (loaded) => {
        await listed(loaded);
        await expect(loaded.locator('[data-slot="sidebar"]')).toHaveAttribute(
          "data-state",
          "collapsed",
        );
      },
    );
  });

  // Recent, Starred and search results in the account's view, their own order in the address.
  // Recent groups this test's items under Today. Starred groups by folder, and other tests star
  // items in folders of their own, whose titles no skeleton can know: it is checked without
  // groups, with its columns.
  for (const view of ["list", "grid"] as const)
    for (const page of ["recent", "starred", "search"] as const)
      test(`the served skeleton of ${page} in ${view} view is where the page will be`, async ({
        page: tab,
        isMobile,
      }) => {
        const { rpc, name } = await folderOfEight(tab);
        for (let index = 0; index < 8; index++)
          await rpc.catalog.bookmark.mutate({
            path: `${name}/Folder ${index}`,
            starred: true,
          });
        const prefs = await rpc.prefs.get.query();
        restore = () => rpc.prefs.set.mutate(prefs);
        await rpc.prefs.set.mutate({
          ...prefs,
          view,
          listGrouping: { starred: "none" },
        });
        expectNewDrawn(
          await checkServedSkeleton(
            tab,
            page === "search"
              ? `/search?q=${encodeURIComponent(name)}&sort=name-desc`
              : `/${page}`,
            widths(isMobile),
            listed,
          ),
        );
      });

  // Shared with me, as the member the folders were shared with sees it, in the account's view.
  for (const view of ["list", "grid"] as const)
    test(`the served skeleton of Shared with me in ${view} view is where the page will be`, async ({
      page,
      context,
      browser,
      isMobile,
    }) => {
      const { name } = await folderOfEight(page);
      const { member, memberContext } = await asMember(
        browser,
        context,
        page,
        isMobile,
        Array.from({ length: 8 }, (_, index) => ({
          path: `${name}/Folder ${index}`,
          permission: "read" as const,
        })),
      );
      try {
        const rpc = await client(memberContext);
        await rpc.prefs.set.mutate({
          ...(await rpc.prefs.get.query()),
          view,
        });
        expectNewDrawn(
          await checkServedSkeleton(
            member,
            "/shared?sort=name-desc",
            widths(isMobile),
            listed,
          ),
        );
      } finally {
        await memberContext.close();
      }
    });

  for (const path of [
    "/trash",
    "/trash?sort=expires-asc",
    "/recent",
    "/settings/appearance",
  ])
    test(`the served skeleton of ${path} is where the page will be`, async ({
      page,
      isMobile,
    }) => {
      // Trash with something in it, as its placeholder shows it.
      if (path.startsWith("/trash")) {
        const { rpc, name } = await folderOfEight(page);
        await rpc.files.delete.mutate({ path: `${name}/Folder 0` });
      }
      const placeholder = await checkServedSkeleton(
        page,
        path,
        widths(isMobile),
        async (loaded) => {
          await expect(loaded.locator("main h1").first()).toBeVisible();
          await settled(loaded);
        },
      );
      if (!path.startsWith("/settings")) expectNewDrawn(placeholder);
    });

  // A folder this page has not listed loads with a placeholder that cannot know what it holds:
  // grouped by type, it holds the place of both types' groups, as most folders hold.
  for (const view of ["list", "grid"] as const)
    test(`a folder of folders and files loading in the app in ${view} view is where the listing will be`, async ({
      page,
      isMobile,
    }) => {
      const { rpc, name } = await folderHolding(page, "both");
      const prefs = await rpc.prefs.get.query();
      restore = () => rpc.prefs.set.mutate(prefs);
      await rpc.prefs.set.mutate({
        ...prefs,
        view,
        listGrouping: { files: "group" },
      });
      const { placeholder, loaded } = await loadInApp(
        page,
        `/browse/${name}`,
        widths(isMobile),
      );
      expectInPlace(placeholder, loaded);
    });

  // A folder of one type is untitled: its entries show where the placeholder's were, then move
  // up into the title's place, which alone sets them apart.
  for (const holds of ["folders", "files"] as const)
    test(`a folder of ${holds} only loading in the app closes its placeholder's group title`, async ({
      page,
      isMobile,
    }) => {
      const { rpc, name } = await folderHolding(page, holds);
      const prefs = await rpc.prefs.get.query();
      restore = () => rpc.prefs.set.mutate(prefs);
      await rpc.prefs.set.mutate({
        ...prefs,
        view: "list",
        listGrouping: { files: "group" },
      });
      const at = widths(isMobile);
      const { placeholder, first, loaded } = await loadInApp(
        page,
        `/browse/${name}`,
        at,
      );
      // It shows where the placeholder's entries were, then closes the title's place.
      const held = placeholder[at.at(-1) ?? 0]?.["entry-0"]?.y;
      expect(Math.abs((first ?? 0) - (held ?? 0))).toBeLessThanOrEqual(1);
      const untitled: Record<number, Shapes> = {};
      for (const [width, shapes] of Object.entries(placeholder)) {
        const title = shapes["section-title"];
        expect(
          title,
          `The placeholder's group title at ${width} px`,
        ).toBeDefined();
        const space = (shapes["entry-0"]?.y ?? 0) - (title?.y ?? 0);
        untitled[Number(width)] = Object.fromEntries(
          Object.entries(shapes)
            .filter(([part]) => part !== "section-title")
            .map(([part, box]) => [
              part,
              /^entry-/.test(part) ? { ...box, y: box.y - space } : box,
            ]),
        );
      }
      expectInPlace(untitled, loaded);
    });

  // A folder this page has listed shows that listing while it loads again, not a placeholder.
  for (const holds of contents)
    test(`a folder holding ${holds === "both" ? "folders and files" : `${holds} only`} listed before shows its listing while it loads again`, async ({
      page,
    }) => {
      const { rpc, name } = await folderHolding(page, holds);
      const prefs = await rpc.prefs.get.query();
      restore = () => rpc.prefs.set.mutate(prefs);
      await rpc.prefs.set.mutate({
        ...prefs,
        view: "list",
        listGrouping: { files: "group" },
      });
      await page.goto(`/browse/${name}`);
      await listed(page);
      const before = await page.evaluate(boxes);
      await goInApp(page, "/trash");
      await expect(page.locator("main h1")).toBeVisible();
      const release = await holdBack(page, (url) =>
        url.pathname.includes("files.list"),
      );
      await goInApp(page, `/browse/${name}`);
      await listed(page);
      await expect(page.locator("[data-entry-skeleton]")).toHaveCount(0);
      const width = page.viewportSize()?.width ?? 0;
      expectInPlace(
        { [width]: before },
        { [width]: await page.evaluate(boxes) },
      );
      release();
    });

  // Recent, Starred, Shared and Trash loading in the app, after a folder: their cards stand and
  // their placeholders take the places of the items that replace them.
  for (const { path, request, placeholder } of [
    {
      path: "/recent",
      request: "catalog.bookmarks",
      placeholder: "[data-entry-skeleton]",
    },
    {
      path: "/starred",
      request: "catalog.bookmarks",
      placeholder: "[data-entry-skeleton]",
    },
    {
      path: "/shared",
      request: "catalog.shared",
      placeholder: "[data-entry-skeleton]",
    },
    {
      path: "/trash",
      request: "trash.list",
      placeholder: "[data-trash-placeholder]",
    },
  ] as const)
    test(`${path} loading in the app is where its items will be`, async ({
      page,
      isMobile,
    }) => {
      const { rpc, name } = await folderOfEight(page);
      for (let index = 0; index < 8; index++)
        await rpc.catalog.bookmark.mutate({
          path: `${name}/Folder ${index}`,
          starred: true,
        });
      if (path === "/trash")
        await rpc.files.delete.mutate({ path: `${name}/Folder 0` });
      // Starred without groups, as above.
      const prefs = await rpc.prefs.get.query();
      restore = () => rpc.prefs.set.mutate(prefs);
      await rpc.prefs.set.mutate({
        ...prefs,
        listGrouping: { starred: "none" },
      });
      const at = widths(isMobile);
      await page.setViewportSize({ width: at[0] ?? 1280, height: 1000 });
      await page.goto(`/browse/${name}`);
      await listed(page);
      const release = await holdBack(page, (url) =>
        url.pathname.includes(request),
      );
      await page.evaluate((href) => {
        history.pushState(null, "", href);
        dispatchEvent(new PopStateEvent("popstate"));
      }, path);
      await expect(page.locator(placeholder).first()).toBeVisible();
      const held = await shapesAt(page, at);
      release();
      expectNewDrawn(held);
      await expect(page.locator(placeholder)).toHaveCount(0);
      // Shared with the administrator holds nothing; its header and tabs stay where they were.
      if (path === "/trash")
        await expect(page.locator("[data-trash-item]").first()).toBeVisible();
      else if (path !== "/shared") await listed(page);
      await settled(page);
      expectInPlace(held, await shapesAt(page, at));
    });

  test("a split view's new pane loading is where its listing will be", async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, "Phones show one folder at a time.");
    const { rpc, name } = await folderHolding(page, "both");
    const prefs = await rpc.prefs.get.query();
    restore = () => rpc.prefs.set.mutate(prefs);
    await rpc.prefs.set.mutate({
      ...prefs,
      view: "grid",
      listGrouping: { files: "group" },
    });
    await page.setViewportSize({ width: 1680, height: 1000 });
    await page.goto(`/browse/${name}/Folder%2000`);
    await expect(page.getByText("This folder is empty")).toBeVisible();
    const release = await holdBack(page, (url) =>
      url.pathname.includes("files.list"),
    );
    await page.goto(
      `/browse/${name}/Folder%2000?right=${encodeURIComponent(name)}`,
    );
    const pane = page.locator('[data-pane="right"]');
    await expect(pane.locator("[data-entry-skeleton]")).toBeVisible();
    const placeholder = await pane.evaluate(paneBoxes);
    release();
    await expect(pane.locator("[data-entry-row]").first()).toBeVisible();
    expectInPlace(
      { 1680: placeholder },
      { 1680: await pane.evaluate(paneBoxes) },
    );
  });
});

/** The pane's title and entries, by name. */
function paneBoxes(pane: Element): Shapes {
  const shapes: Shapes = {};
  const entries = [
    ...pane.querySelectorAll("[data-entry-placeholder], [data-entry-row]"),
  ].sort((a, b) => {
    const one = a.getBoundingClientRect();
    const other = b.getBoundingClientRect();
    return one.y - other.y || one.x - other.x;
  });
  const title = pane.querySelector('[data-shape="section-title"]');
  for (const [name, element] of [
    ["section-title", title],
    ...entries.map((entry, index) => [`entry-${index}`, entry] as const),
  ] as const) {
    if (!element) continue;
    const { x, y, width, height } = element.getBoundingClientRect();
    shapes[name] = { x, y, width, height };
  }
  return shapes;
}
