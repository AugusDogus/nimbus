import { afterEach, expect, spyOn, test } from "bun:test";
import { motionValue } from "motion/react";
import { CodeLoad } from "@/lib/code-load";
import { MotionEngine } from "./motion-features";

afterEach(() => CodeLoad.dismiss());

test("when the engine does not load, a value jumps to its target, the notice shows, and the next use tries again", async () => {
  const load = spyOn(CodeLoad, "load").mockRejectedValue(new Error("chunk"));
  try {
    const value = motionValue(0);
    const stoppedValue = motionValue(0);
    let completed = 0;
    MotionEngine.animate(value, 1, { onComplete: () => completed++ });
    MotionEngine.animate(stoppedValue, 1, {}).stop();
    await Bun.sleep(0);
    expect(value.get()).toBe(1);
    expect(completed).toBe(1);
    expect(stoppedValue.get()).toBe(0);
    expect(CodeLoad.notice()).toBe("unavailable");
    expect(load).toHaveBeenCalledTimes(1);

    MotionEngine.animate(value, 2, {});
    await Bun.sleep(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(value.get()).toBe(2);
  } finally {
    load.mockRestore();
  }
});
