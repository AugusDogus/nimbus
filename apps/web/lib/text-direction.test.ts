import { expect, test } from "bun:test";
import { TextDirection } from "./text-direction";

test("text reads in the direction of its first letter", () => {
  expect(TextDirection.of("Budget.xlsx")).toBe("ltr");
  expect(TextDirection.of("דוח רבעוני.pdf")).toBe("rtl");
  expect(TextDirection.of("تقرير.pdf")).toBe("rtl");
  // Digits and punctuation have no direction of their own: the first letter decides.
  expect(TextDirection.of("2024 - דוח.pdf")).toBe("rtl");
  expect(TextDirection.of("2024 - Report.pdf")).toBe("ltr");
  expect(TextDirection.of("Report דוח.pdf")).toBe("ltr");
});

test("text without letters reads left to right", () => {
  expect(TextDirection.of("2024-12-10")).toBe("ltr");
  expect(TextDirection.of("")).toBe("ltr");
});

test("the reversed direction is the other one", () => {
  expect(TextDirection.reversed("ltr")).toBe("rtl");
  expect(TextDirection.reversed("rtl")).toBe("ltr");
});
