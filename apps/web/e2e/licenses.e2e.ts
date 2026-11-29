import { expect } from "@playwright/test";
import { BuiltInIconThemes } from "../lib/icon-themes";
import { test } from "./helpers";

test("Licenses lists the icon sets and adapted work with their texts, and Appearance shows none of it", async ({
  page,
  isMobile,
}, testInfo) => {
  await page.goto("/settings/appearance");
  if (isMobile)
    await page
      .getByRole("button", { name: "Toggle Sidebar", exact: true })
      .click();
  await page
    .getByRole("navigation", { name: "Settings", exact: true })
    .getByRole("link", { name: "Licenses", exact: true })
    .click();
  await expect(page).toHaveURL("/settings/licenses");
  await expect(
    page.getByRole("heading", { name: "Licenses", exact: true, level: 1 }),
  ).toBeVisible();

  const iconSets = page.getByRole("list", {
    name: "File icon sets",
    exact: true,
  });
  for (const set of BuiltInIconThemes.all) {
    const row = iconSets
      .getByRole("listitem")
      .filter({ hasText: set.name })
      .first();
    await expect(row).toBeVisible();
    if (set.credit && set.homepage)
      await expect(
        row.getByRole("link", { name: set.credit, exact: true }),
      ).toHaveAttribute("href", set.homepage);
  }
  // The bundled set ships its licence; the server sends it.
  const material = await iconSets
    .getByRole("link", { name: "Material+ license", exact: true })
    .getAttribute("href");
  expect(material).not.toBeNull();
  const materialText = await page.request.get(material ?? "");
  expect(materialText.status()).toBe(200);
  expect(await materialText.text()).toContain("MIT License");

  const adapted = page.getByRole("list", { name: "Adapted work", exact: true });
  await expect(adapted.getByRole("listitem")).toHaveCount(2);
  for (const [name, licence, notice, text] of [
    [
      "Color themes and settings layout",
      "/licenses/t3-code/LICENSE",
      "/licenses/t3-code/NOTICE",
      "MIT License",
    ],
    [
      "Nimbus logo",
      "/licenses/nimbus-logo/LICENSE",
      "/licenses/nimbus-logo/NOTICE",
      "Apache License",
    ],
  ] as const) {
    await expect(
      adapted.getByRole("link", { name: `${name} license`, exact: true }),
    ).toHaveAttribute("href", licence);
    await expect(
      adapted.getByRole("link", { name: `${name} notice`, exact: true }),
    ).toHaveAttribute("href", notice);
    for (const [href, expected] of [
      [licence, text],
      [notice, "Source:"],
    ]) {
      const response = await page.request.get(href);
      expect(response.status(), href).toBe(200);
      expect(response.headers()["content-type"], href).toBe(
        "text/plain; charset=utf-8",
      );
      expect(await response.text(), href).toContain(expected);
    }
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("licenses.png"),
    fullPage: true,
    animations: "disabled",
  });

  await page.goto("/settings/appearance");
  await expect(
    page.getByRole("button", { name: "Use Material+ file icons", exact: true }),
  ).toBeVisible();
  const main = page.locator("main");
  await expect(main.getByText(/licen[cs]e/i)).toHaveCount(0);
  for (const set of BuiltInIconThemes.all)
    if (set.credit) await expect(main.getByText(set.credit)).toHaveCount(0);
});
