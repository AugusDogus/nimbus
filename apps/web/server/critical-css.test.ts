import { expect, test } from "bun:test";
import { CriticalCss } from "./critical-css";

const critical = (css: string, markup: string) =>
  CriticalCss.parse(css).for(markup);

test("keeps the rules for classes in the markup, and only those", () => {
  const css = ".flex{display:flex}.grid{display:grid}.md\\:p-2{padding:2px}";
  expect(critical(css, '<div class="flex md:p-2"></div>')).toBe(
    ".flex{display:flex}.md\\:p-2{padding:2px}",
  );
});

test("keeps selectors that apply and drops the rest of a selector list", () => {
  expect(critical(".a,.b,span{color:red}", '<div class="a"></div>')).toBe(
    ".a{color:red}",
  );
});

test("keeps the page's own elements and theme classes", () => {
  const css =
    "html,:host{line-height:1.5}body{margin:0}code,pre{font-family:mono}.dark .x{color:red}";
  expect(critical(css, '<div class="x"></div>')).toBe(
    "html,:host{line-height:1.5}body{margin:0}.dark .x{color:red}",
  );
});

test("drops hover, focus and active states, which a placeholder never has", () => {
  const css =
    ".a:hover{color:red}.a:focus-visible{color:red}.a:first-child{color:blue}@media (hover:hover){.a{color:green}}";
  expect(critical(css, '<div class="a"></div>')).toBe(
    ".a:first-child{color:blue}",
  );
});

test("matches attributes by name and value", () => {
  const css =
    '.a[data-state=open]{color:red}.a[data-state="closed"]{color:blue}.a[data-x]{color:green}[data-slot=icon]{color:gray}';
  expect(
    critical(
      css,
      '<div class="a" data-state="closed"><i data-slot="icon"></i></div>',
    ),
  ).toBe('.a[data-state="closed"]{color:blue}[data-slot=icon]{color:gray}');
});

test("reads escaped class names and selector arguments", () => {
  const css =
    ":is(.\\*\\:data-\\[slot\\=x\\]\\:h-1\\.5>*)[data-slot=x]{height:6px}:where(.missing,.a) .b{color:red}:not(.missing).b{color:blue}";
  expect(
    critical(
      css,
      '<div class="a *:data-[slot=x]:h-1.5"><div class="b" data-slot="x"></div></div>',
    ),
  ).toBe(css);
});

test("keeps conditional blocks that hold kept rules, and every layer in order", () => {
  const css =
    "@layer theme{:root{--a:1px}}@layer utilities{@media (width>=48rem){.p{padding:var(--a)}.q{padding:0}}}@layer extra{.q{margin:0}}";
  expect(critical(css, '<div class="p"></div>')).toBe(
    "@layer theme{:root{--a:1px}}@layer utilities{@media (width>=48rem){.p{padding:var(--a)}}}@layer extra{}",
  );
});

test("keeps only the custom properties, @property rules and animations in use", () => {
  const css = [
    "@property --tw-used{syntax:'*';inherits:false}",
    "@property --tw-unused{syntax:'*';inherits:false}",
    ":root{--animate-pulse:pulse 2s infinite;--color:red;--unused:blue;--inline:green}",
    "*,:before{--tw-used:0;--tw-unused:0}",
    ".a{animation:var(--animate-pulse);color:var(--color);translate:var(--tw-used)}",
    "@keyframes pulse{50%{opacity:.5}}",
    "@keyframes spin{to{rotate:1turn}}",
  ].join("");
  expect(
    critical(css, '<div class="a" style="color:var(--inline)"></div>'),
  ).toBe(
    [
      "@property --tw-used{syntax:'*';inherits:false}",
      ":root{--animate-pulse:pulse 2s infinite;--color:red;--inline:green}",
      "*,:before{--tw-used:0}",
      ".a{animation:var(--animate-pulse);color:var(--color);translate:var(--tw-used)}",
      "@keyframes pulse{50%{opacity:.5}}",
    ].join(""),
  );
});

test("keeps the font faces of the families in use", () => {
  const css =
    '@font-face{font-family:Inter Variable;src:url(/assets/inter.woff2)}@font-face{font-family:Geist Mono;src:url(/assets/mono.woff2)}:root{--font-sans:"Inter Variable",sans-serif;--font-mono:"Geist Mono"}body{font-family:var(--font-sans)}';
  expect(critical(css, "<p></p>")).toBe(
    '@font-face{font-family:Inter Variable;src:url(/assets/inter.woff2)}:root{--font-sans:"Inter Variable",sans-serif}body{font-family:var(--font-sans)}',
  );
});

test("keeps values holding semicolons and braces whole", () => {
  const css =
    '.a{background:url("data:image/svg+xml;utf8,<svg>{}</svg>");content:";"}';
  expect(critical(css, '<div class="a"></div>')).toBe(css);
});
