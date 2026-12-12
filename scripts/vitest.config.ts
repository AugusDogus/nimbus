import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.effect.test.ts"],
    exclude: [...configDefaults.exclude, ".reference/**"],
  },
});
