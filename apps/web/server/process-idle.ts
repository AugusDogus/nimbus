/** An idle process must never keep the Bun server or test runner alive. */
export const retireAfter = (ms: number) => (end: () => void) => {
  const timer = setTimeout(end, ms);
  timer.unref();
  return () => clearTimeout(timer);
};
