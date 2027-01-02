import { configDefaults, defineConfig } from "vitest/config";

import { noSkippedTests } from "./test/no-skipped-tests.ts";

/** These keep the processor busy, which would upset tests that measure time. */
const dockerTests = [
  "apps/control-plane/test/docker-git-code.test.ts",
  "apps/control-plane/test/docker-preview.test.ts",
  "packages/sandbox/test/docker-egress.test.ts",
  "packages/sandbox/test/docker-try-hosts.test.ts",
  "packages/sandbox/test/provider.test.ts",
];
/** Apart, so that GitHub can run them at the same time as the others. These build the agent's image. */
const dockerAgentTests = [
  "apps/control-plane/test/docker-compare.test.ts",
  "apps/control-plane/test/docker-real-program.test.ts",
  "apps/control-plane/test/docker-try-agent.test.ts",
  "packages/runner/test/docker-claude-runner.test.ts",
];
const dockerProviderTests = ["packages/sandbox/test/docker-provider.test.ts"];
const allDockerTests = [...dockerTests, ...dockerAgentTests, ...dockerProviderTests];

/** These open the web app in a browser, so it is built once for all of them. */
const browserTests = [
  "app-comments",
  "live-run",
  "recorded-run",
  "repos-and-runs",
  "start-run",
].map((name) => `apps/web/test/${name}.test.ts`);

// GitHub runs each of these projects on a machine of its own. Add a new one to check.yml too.
export default defineConfig({
  test: {
    reporters: [...configDefaults.reporters, noSkippedTests],
    // A test that checks nothing fails. The projects take this over through `extends`.
    expect: { requireAssertions: true },
    projects: [
      {
        extends: true,
        test: {
          name: "main",
          // ESLint refuses tests in any other file, so change `testFiles` in eslint.config.js with this.
          include: ["test/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...allDockerTests, ...browserTests],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: browserTests,
          globalSetup: "apps/web/test/build-app.ts",
          // Here, waiting for something to show is the check, and Vitest does not count it.
          expect: { requireAssertions: false },
          sequence: { groupOrder: 0 },
        },
      },
      // These run once every other test has finished.
      {
        extends: true,
        test: { name: "docker", include: dockerTests, sequence: { groupOrder: 1 } },
      },
      {
        extends: true,
        test: { name: "docker-agent", include: dockerAgentTests, sequence: { groupOrder: 1 } },
      },
      {
        extends: true,
        test: {
          name: "docker-provider",
          include: dockerProviderTests,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
