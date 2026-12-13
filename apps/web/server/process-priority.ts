/** `nice -n 19` and `ionice -c3` where installed: lowest CPU priority, idle-only disk time. */
export function lowPriority() {
  const prefix: string[] = [];
  const nice = Bun.which("nice");
  const ionice = Bun.which("ionice");
  if (nice) prefix.push(nice, "-n", "19");
  if (ionice) prefix.push(ionice, "-c3");
  return prefix;
}

// Header readers run in the foreground for an open preview and in the content worker for backfill.
export const decoderPriority = Bun.isMainThread ? [] : lowPriority();
