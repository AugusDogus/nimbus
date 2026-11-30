const startOfDay = (at: Date) =>
  new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/** How many calendar days before `now` the moment `at` was, by the local clock: 0 for today. */
function daysAgo(at: number, now: number): number {
  // Rounded: a day with a clock change is an hour shorter or longer.
  return Math.round(
    (startOfDay(new Date(now)) - startOfDay(new Date(at))) / 86_400_000,
  );
}

/**
 * When `at` was, as a list's one short column says it: minutes or hours ago today, Yesterday,
 * the weekday within a week, then the date, with its year when it is not this one's.
 */
function short(at: number, now: number, locale?: string): string {
  const ago = daysAgo(at, now);
  if (ago <= 0) {
    const minutes = Math.max(0, Math.round((now - at) / 60_000));
    if (minutes < 1) return "Just now";
    return minutes < 60
      ? `${minutes} min ago`
      : `${Math.round(minutes / 60)} h ago`;
  }
  if (ago === 1) return "Yesterday";
  const date = new Date(at);
  if (ago < 7) return date.toLocaleDateString(locale, { weekday: "short" });
  return date.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date(now).getFullYear()
      ? {}
      : { year: "numeric" }),
  });
}

/** The full date and time of `at`, for a short one's tooltip. */
const full = (at: number, locale?: string) =>
  new Date(at).toLocaleString(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export const When = { daysAgo, short, full } as const;
