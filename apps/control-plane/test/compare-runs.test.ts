import type { RunEvent } from "@artisan/core";
import { expect, it } from "vitest";

import { examples } from "../../../packages/core/test/examples.ts";
import { isAnswer, plan, summarize, whyNotComparable } from "../dev/compare-runs.ts";

const ISSUES = [3, 5].map((number) => ({ number, title: `Issue ${String(number)}`, text: "" }));
const result = {
  ...{ status: "pull_request_open", why: null, check: "passed" as const, base: "abc" },
  ...{ agentMicroUsd: 10_000, requests: 10, workedMs: 60_000, lookups: [] },
};

it("plans each issue twice with lookup and twice without, and neither always first", () => {
  const { runs } = plan(ISSUES);
  expect(new Set(runs.map(({ name }) => name)).size).toBe(8);
  for (const { number } of ISSUES) {
    const own = runs.filter(({ issue }) => issue === number).map(({ hasLookup }) => hasLookup);
    // One pair, and later the same pair the other way around.
    expect(own[0]).not.toBe(own[1]);
    expect(own.slice(2)).toEqual([own[1], own[0]]);
  }
});

it("counts only runs that show what an agent can do", () => {
  const pausedFor = (reason: string) => {
    const { payload, ...event } = examples["run.paused"];
    return [{ ...event, payload: { ...payload, reason } }] as unknown as RunEvent[];
  };
  const opened = [examples["run.pull_request_opened"]] as unknown as RunEvent[];
  expect(isAnswer(opened)).toBe(true);
  for (const reason of ["run_limit", "check_keeps_failing"]) {
    expect(isAnswer(pausedFor(reason))).toBe(true);
  }
  // The limit of all runs together, a fault, and a person who stopped it.
  for (const reason of ["month_limit", "service_unavailable", "internal_error"]) {
    expect(isAnswer(pausedFor(reason))).toBe(false);
  }
  expect(isAnswer([examples["run.stopped"]] as unknown as RunEvent[])).toBe(false);
});

it("says when runs started from different code", () => {
  const { issues, runs } = plan(ISSUES);
  const from = (...bases: (string | null)[]) => ({
    issues,
    runs: runs.map((run, i) => ({ ...run, result: { ...result, base: bases[i] ?? null } })),
  });
  // One whose check failed hands nothing over, and so has none.
  expect(whyNotComparable(from("abc", null, "abc"))).toBeNull();
  expect(whyNotComparable(from("abc", "def"))).toContain("has changed");
});

it("sums up what the runs came to", () => {
  const { issues, runs } = plan(ISSUES);
  const lookups = [{ question: "How?", outcome: "answered", microUsd: 14_000 }];
  const failed = { ...result, status: "paused", agentMicroUsd: 30_000, requests: 21 };
  let isFirst = true;
  const text = summarize({
    issues,
    runs: runs.map((run) => {
      if (run.issue !== 3) return run;
      if (!run.hasLookup) return { ...run, result };
      const now = isFirst ? { ...result, lookups } : failed;
      isFirst = false;
      return { ...run, result: now };
    }),
  }).join("\n");
  expect(text).toContain(
    "With lookup:    1 of 2 passed, $0.0200 for the agent, 1.0 minutes, 15.5 requests, 1 lookups for $0.0140 in all",
  );
  expect(text).toContain("Without lookup: 2 of 2 passed, $0.0100 for the agent");
  expect(text).toContain("With lookup:    no result yet");
});
