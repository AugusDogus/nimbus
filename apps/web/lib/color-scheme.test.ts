import { afterAll, beforeAll, expect, test } from "bun:test";
import { subscribe } from "./color-scheme";

/** Every list `matchMedia` returned: a browser makes a new one for each call. */
const lists: EventTarget[] = [];
let reads = 0;
const page = {
  window: Object.assign(new EventTarget(), {
    matchMedia: () => {
      const list = Object.assign(new EventTarget(), { matches: false });
      lists.push(list);
      return list;
    },
  }),
  localStorage: {
    getItem: () => {
      reads++;
      return "light";
    },
  },
  document: {
    documentElement: {
      classList: { contains: () => true },
      style: { colorScheme: "light" },
    },
  },
};

const before = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  for (const [name, value] of Object.entries(page)) {
    before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
});
afterAll(() => {
  for (const [name, descriptor] of before)
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
});

const systemChanges = () => {
  for (const list of lists) list.dispatchEvent(new Event("change"));
};

test("follows the system's scheme while subscribed, and stops after the last one leaves", () => {
  let heard = 0;
  for (let round = 0; round < 2; round++) {
    const leave = subscribe(() => heard++);
    systemChanges();
    expect(heard).toBe(round + 1);
    leave();
  }
  reads = 0;
  systemChanges();
  expect(heard).toBe(2);
  expect(reads).toBe(0);
});
