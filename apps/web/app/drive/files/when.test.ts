import { expect, test } from "bun:test";
import { When } from "./when";

// Sunday 29 November 2026, 3 pm, local time.
const now = new Date(2026, 10, 29, 15).getTime();
const at = (month: number, day: number, hour: number, year = 2026) =>
  new Date(year, month, day, hour).getTime();

test("a short when reads as recent time, a weekday, then a date", () => {
  const short = (moment: number) => When.short(moment, now, "en-US");
  expect(short(now - 20_000)).toBe("Just now");
  expect(short(now - 25 * 60_000)).toBe("25 min ago");
  expect(short(at(10, 29, 8))).toBe("7 h ago");
  expect(short(at(10, 28, 23))).toBe("Yesterday");
  expect(short(at(10, 24, 9))).toBe("Tue");
  expect(short(at(10, 2, 9))).toBe("Nov 2");
  expect(short(at(8, 14, 9, 2025))).toBe("Sep 14, 2025");
});

test("days are counted by the calendar, not by 24 hours", () => {
  expect(When.daysAgo(at(10, 29, 0), now)).toBe(0);
  expect(When.daysAgo(at(10, 28, 23), now)).toBe(1);
  expect(When.daysAgo(at(10, 22, 18), now)).toBe(7);
});
