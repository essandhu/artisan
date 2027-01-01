import type { RepoSummary } from "@artisan/core";
import { expect, it } from "vitest";

import { formatSize, lookupsOf, readIssue } from "../src/start/start-words.ts";

const repo = (lookups: RepoSummary["lookups"] = null): RepoSummary => ({
  ...{ id: "r", owner: "Acme", name: "reading.list", lookups },
});

it("says where agents may look things up", () => {
  expect(lookupsOf(repo())).toBe("Off for this repo");
  const only = (...sites: string[]) => lookupsOf(repo({ sites, isWholeWeb: false }));
  expect(only("react.dev")).toBe("Only the site listed for this repo");
  expect(only("react.dev", "nextjs.org")).toBe("Only the 2 sites listed for this repo");
  expect(lookupsOf(repo({ sites: ["react.dev"], isWholeWeb: true }))).toMatch(/^The whole web/);
});

it.each(["41", " #41 ", "https://github.com/acme/Reading.List/issues/41#issuecomment-7"])(
  "reads the issue %s",
  (typed) => {
    expect(readIssue(typed, repo())).toEqual({ number: 41 });
  },
);

it.each([
  ["", "Enter the issue’s number"],
  ["0", "Enter the issue’s number"],
  ["the search one", "Enter the issue’s number"],
  ["https://github.com/acme/reading.list/pull/41", "Enter the issue’s number"],
  ["https://github.com/acme/other/issues/41", "That issue is in acme/other."],
])("does not take %j for an issue", (typed, problem) => {
  expect(readIssue(typed, repo())).toEqual({ problem: expect.stringContaining(problem) as string });
});

it("writes sizes as a person would", () => {
  expect([12, 213_900, 999_600, 4_900_000].map(formatSize)).toEqual([
    ...["12 bytes", "214 KB", "1.0 MB", "4.9 MB"],
  ]);
});
