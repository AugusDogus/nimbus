import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { Sidebar, SidebarProvider } from "./sidebar";

const render = (open: boolean) =>
  renderToString(
    <SidebarProvider defaultOpen={open} peek="none">
      <Sidebar>
        <a href="/">Nimbus home</a>
      </Sidebar>
    </SidebarProvider>,
  );

test("a collapsed sidebar takes its links out of the tab order and the accessibility tree", () => {
  expect(render(false)).toMatch(/ inert=""[^>]*>.*Nimbus home/);
  expect(render(true)).toContain("Nimbus home");
  expect(render(true)).not.toContain("inert");
});
