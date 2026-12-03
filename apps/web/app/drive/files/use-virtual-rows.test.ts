import { describe, expect, it } from "bun:test";
import { keptRoom } from "./use-virtual-rows";

describe("keptRoom", () => {
  it("grows at once to what toasts need", () => {
    expect(keptRoom(0, 72, 0)).toBe(72);
  });

  it("keeps what is in view once toasts are gone, so nothing moves", () => {
    expect(keptRoom(72, 0, 0)).toBe(72);
  });

  it("gives up only what is out of view below", () => {
    expect(keptRoom(72, 0, 30)).toBe(42);
    expect(keptRoom(72, 0, 500)).toBe(0);
    expect(keptRoom(72, 20, 500)).toBe(20);
  });
});
