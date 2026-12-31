import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // ESLint refuses tests in any other file, so change `testFiles` in eslint.config.js with this.
    include: ["test/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"],
  },
});
