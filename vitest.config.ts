import { configDefaults, defineConfig } from "vitest/config";

/** These keep the processor busy, which would upset tests that measure time. */
const dockerTests = [
  "apps/control-plane/test/docker-git-code.test.ts",
  "apps/control-plane/test/docker-preview.test.ts",
  "apps/control-plane/test/docker-try-agent.test.ts",
  "packages/runner/test/docker-claude-runner.test.ts",
  "packages/sandbox/test/docker-egress.test.ts",
  "packages/sandbox/test/docker-provider.test.ts",
  "packages/sandbox/test/provider.test.ts",
];

/** These open the web app in a browser, so it is built once for all of them. */
const browserTests = [
  "apps/web/test/live-run.test.ts",
  "apps/web/test/repos-and-runs.test.ts",
  "apps/web/test/start-run.test.ts",
];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "main",
          // ESLint refuses tests in any other file, so change `testFiles` in eslint.config.js with this.
          include: ["test/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...dockerTests, ...browserTests],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: "browser",
          include: browserTests,
          globalSetup: "apps/web/test/build-app.ts",
          sequence: { groupOrder: 0 },
        },
      },
      // Runs once every other test has finished.
      { test: { name: "docker", include: dockerTests, sequence: { groupOrder: 1 } } },
    ],
  },
});
