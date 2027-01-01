import type { Reporter } from "vitest/node";

/** Fails a run in CI that skipped a test, in whatever way. Elsewhere, some need what is not there. */
export const noSkippedTests: Reporter = {
  onTestRunEnd(modules) {
    if (!process.env["CI"]) return;
    const skipped = modules.flatMap((module) =>
      [...module.children.allTests("skipped")].map(
        (test) => `${module.relativeModuleId} > ${test.fullName}`,
      ),
    );
    if (skipped.length === 0) return;
    console.error(`CI must run every test, and these were skipped:\n${skipped.join("\n")}`);
    process.exitCode = 1;
  },
};
