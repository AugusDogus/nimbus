import {
  LazyMotion,
  type MotionValue,
  type ValueAnimationTransition,
} from "motion/react";
import type { ReactNode } from "react";
import { CodeLoad } from "@/lib/code-load";

type Engine = typeof import("@/lib/motion-features");

let engine: Engine | null = null;
let loading: Promise<Engine> | null = null;

let arrived: (loaded: Engine) => void = () => undefined;
/** Settles once the engine has loaded, however many tries that takes; it never rejects. */
const arrival = new Promise<Engine>((resolve) => {
  arrived = resolve;
});

/**
 * Motion's animation engine, loaded once. A load that fails, also after its retries, shows the
 * code load notice, and the next use tries again.
 */
function loadEngine(): Promise<Engine> {
  loading ??= CodeLoad.load(() => import("@/lib/motion-features")).then(
    (loaded) => {
      engine = loaded;
      arrived(loaded);
      return loaded;
    },
    (error: unknown) => {
      loading = null;
      CodeLoad.failed(error);
      throw error;
    },
  );
  return loading;
}

/** LazyMotion asks only once and handles no failure, so it waits for whichever try succeeds. */
const features = () => {
  loadEngine().catch(() => {
    // The notice says so and offers Reload.
  });
  return arrival.then((loaded) => loaded.domAnimation);
};

/**
 * Animates the `m` components inside it once motion's engine has loaded, which starts when this
 * first renders. Until then they draw as their `initial` state, or their `animate` state where
 * `initial` is false, and stay there; so anything shown at first paint sets `initial={false}` or
 * draws the same in both states. `strict` makes a full `motion` component inside it throw, as it
 * would bring the engine back into the page's first code.
 */
export function MotionFeatures({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={features} strict>
      {children}
    </LazyMotion>
  );
}

export const MotionEngine = {
  /** Starts loading the engine, so what needs it next does not wait. */
  preload: (): Promise<unknown> => loadEngine(),

  /**
   * Animates `value` to `to`, at once when the engine has loaded and otherwise once it has.
   * Stopping before then cancels it. When the engine does not load, `value` jumps to `to`.
   */
  animate(
    value: MotionValue<number>,
    to: number,
    options: ValueAnimationTransition<number>,
  ): { stop(): void } {
    if (engine) return engine.animate(value, to, options);
    let run: { stop(): void } | null = null;
    let stopped = false;
    void loadEngine().then(
      (loaded) => {
        if (!stopped) run = loaded.animate(value, to, options);
      },
      () => {
        if (stopped) return;
        value.set(to);
        options.onComplete?.();
      },
    );
    return {
      stop() {
        stopped = true;
        run?.stop();
      },
    };
  },
} as const;
