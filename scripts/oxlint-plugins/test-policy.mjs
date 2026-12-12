import { definePlugin, defineRule } from "@oxlint/plugins";
const browserLaunchers = new Set(["launchBrowser", "openBrowser"]);
const browserEngines = new Set(["chromium", "firefox", "webkit", "_electron"]);
const playwrightModules = new Set([
  "playwright",
  "playwright-core",
  "@playwright/test",
]);
const launchCalls = new Set([
  "launch",
  "launchPersistentContext",
  "launchServer",
  "connectOverCDP",
]);

const calleeName = (node) =>
  node.type === "Identifier"
    ? node.name
    : node.type === "MemberExpression" &&
        !node.computed &&
        node.property.type === "Identifier"
      ? `${calleeName(node.object) ?? ""}.${node.property.name}`
      : undefined;

const noBrowserInTests = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "The in-process suite runs where there is no browser; behavior that needs one is proven by a journey.",
    },
    messages: {
      browser:
        "{{name}} launches a browser. The in-process suite (bun run test) runs where there is no browser, as the gate's tests job does; behavior that needs one is proven by a Playwright scenario (apps/web/e2e/*.e2e.ts). Drive the harness's own code without Chromium, or write a journey.",
    },
  },
  create: (context) => {
    return {
      ImportDeclaration(node) {
        const source = String(node.source.value);
        for (const specifier of node.specifiers) {
          if (
            specifier.type !== "ImportSpecifier" ||
            specifier.imported.type !== "Identifier"
          )
            continue;
          const name = specifier.imported.name;
          if (
            browserLaunchers.has(name) ||
            (playwrightModules.has(source) && browserEngines.has(name))
          )
            context.report({
              node: specifier,
              messageId: "browser",
              data: { name },
            });
        }
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        const [engine, call] = name?.split(".").slice(-2) ?? [];
        if (
          engine !== undefined &&
          call !== undefined &&
          browserEngines.has(engine) &&
          launchCalls.has(call)
        )
          context.report({
            node: node.callee,
            messageId: "browser",
            data: { name: name ?? call },
          });
      },
    };
  },
});

export default definePlugin({
  meta: { name: "test-policy" },
  rules: {
    "no-browser-in-tests": noBrowserInTests,
  },
});
