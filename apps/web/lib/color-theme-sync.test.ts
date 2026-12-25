import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { ColorThemeSync } from "./color-theme-sync";
import { ThemeOutbox } from "./theme-outbox";
import { ThemePreferences, themeOwnerStorageKey } from "./theme-preferences";

const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
};
/** What the code under test reads of the browser; the page has no entry script to check. */
const browser = {
  localStorage: storage,
  document: { querySelector: () => null },
};
const before = new Map<string, PropertyDescriptor | undefined>();
/** The procedures the server was asked for, in order. */
const asked: string[] = [];
let served: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | null = null;

beforeAll(() => {
  for (const [name, value] of Object.entries(browser)) {
    before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  served = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        const path = new URL(url, "https://nimbus.test").pathname;
        const procedures = path.slice("/api/trpc/".length).split(",");
        asked.push(...procedures);
        return Response.json(
          procedures.map(() => ({ result: { data: ThemePreferences.empty } })),
        );
      },
      { preconnect: () => undefined },
    ),
  );
});
afterAll(() => {
  served?.mockRestore();
  for (const [name, descriptor] of before)
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
});
beforeEach(() => {
  stored.clear();
  asked.length = 0;
});

const changes = () =>
  asked.filter((path) => path === "appearance.changeColorThemes").length;

test("an unsent change is sent for the account that made it, never for the next one to sign in", async () => {
  stored.set(themeOwnerStorageKey, "ann");
  expect(ThemeOutbox.stage({ kind: "reset" }, "ann").ok).toBe(true);

  // Each load of the app reconciles once; another account between stands for a new load.
  await ColorThemeSync.reconcile("ben");
  await ColorThemeSync.reconcile("cat");
  await ColorThemeSync.reconcile("ben");
  expect(asked).toContain("appearance.colorThemes");
  expect(changes()).toBe(0);

  await ColorThemeSync.reconcile("ann");
  expect(changes()).toBe(1);
  expect(ThemeOutbox.pending("ann")).toEqual([]);
});

test("a change made before this browser's copy was the account's is still sent", async () => {
  stored.set(themeOwnerStorageKey, "ann");
  expect(ThemeOutbox.stage({ kind: "reset" }, "dee").ok).toBe(true);
  await ColorThemeSync.reconcile("dee");
  expect(changes()).toBe(1);
});

test("a change with no account recorded is not sent", async () => {
  stored.set(themeOwnerStorageKey, "eve");
  stored.set(
    "nimbus-themes-outbox",
    JSON.stringify([{ id: "1", change: { kind: "reset" }, previous: null }]),
  );
  await ColorThemeSync.reconcile("eve");
  expect(changes()).toBe(0);
});
