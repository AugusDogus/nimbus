/**
 * Motion's animation engine: the features that animate `m` components and `animate` for motion
 * values. Pages load it after they start (see MotionFeatures), so it stays out of their first
 * code; import it only with `import()`.
 */
export { animate, domAnimation } from "motion/react";
