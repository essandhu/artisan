import type { RepoSettings } from "@artisan/core";
import { describe, expect, it } from "vitest";

import { repoIdOfPath, repoPath } from "../src/repos/repo-path.ts";
import {
  mergeTyped,
  NO_SETTINGS,
  readRepoName,
  readTyped,
  typedFrom,
  type TypedSettings,
} from "../src/repos/typed-settings.ts";

const SETTINGS: RepoSettings = {
  defaultBranch: "main",
  checkCommand: "pnpm check",
  preview: { command: "pnpm dev", port: 3000 },
  allowedHosts: ["registry.npmjs.org", "github.com"],
  lookups: { sites: ["react.dev"], isWholeWeb: false, perAttempt: 5 },
};
const TYPED = typedFrom(SETTINGS);
const typed = (change: Partial<TypedSettings>) => readTyped({ ...TYPED, ...change });

describe("the settings that were typed", () => {
  it("gives back what was saved", () => {
    expect(readTyped(TYPED).settings).toEqual(SETTINGS);
  });

  it("reads hosts the way people write them", () => {
    const sites = " https://React.dev/ \n\nnextjs.org, react.dev\n";
    expect(typed({ sites }).settings?.lookups.sites).toEqual(["react.dev", "nextjs.org"]);
  });

  it("keeps the sites while lookups are off", () => {
    const { settings } = typed({ web: "nothing", perAttempt: "" });
    expect(settings?.lookups).toEqual({ sites: ["react.dev"], isWholeWeb: false, perAttempt: 0 });
    expect(settings && typedFrom(settings)).toMatchObject({ web: "nothing", sites: "react.dev" });
  });

  it("loses no site when lookups go off while one cannot be read", () => {
    const change = { ...TYPED, sites: "nextjs.org\nvite.dev/guide" };
    for (const web of ["nothing", "whole"] as const) {
      const { settings } = readTyped({ ...change, web }, SETTINGS);
      expect(settings?.lookups.sites).toEqual(["react.dev"]);
    }
    // A new repo has none to go back to.
    expect(readTyped({ ...change, web: "nothing" }).settings?.lookups.sites).toEqual([
      "nextjs.org",
    ]);
  });

  it("has no preview without a command", () => {
    expect(typed({ previewCommand: " " }).settings?.preview).toBeNull();
  });

  it.each<[string, Partial<TypedSettings>, string]>([
    ["checkCommand", { checkCommand: " " }, "Enter the command that checks the work"],
    ["checkCommand", { checkCommand: "x".repeat(2001) }, "has 2,001 characters"],
    ["previewPort", { previewPort: "" }, "Enter the port"],
    ["previewPort", { previewPort: "70000" }, "Enter the port"],
    ["allowedHosts", { allowedHosts: "127.0.0.1" }, "“127.0.0.1” can’t be used"],
    ["sites", { sites: "react.dev/learn" }, "“react.dev/learn” can’t be used"],
    ["sites", { sites: "" }, "Enter at least one site"],
    [
      "sites",
      { sites: Array.from({ length: 65 }, (_, i) => `s${String(i)}.dev`).join("\n") },
      "65",
    ],
    ["perAttempt", { perAttempt: "0" }, "from 1 to 100"],
    ["perAttempt", { perAttempt: "101" }, "from 1 to 100"],
    ["defaultBranch", { defaultBranch: "a b" }, "Enter the name of a branch"],
  ])("says what is wrong with %s", (field, change, words) => {
    const { problems } = typed(change);
    expect(Object.keys(problems ?? {})).toEqual([field]);
    expect(Object.values(problems ?? {})[0]).toContain(words);
  });

  it("keeps a person's words beside what someone else saved", () => {
    const mine = { ...TYPED, checkCommand: "make mine", sites: "nextjs.org" };
    const newest = { ...TYPED, checkCommand: "make theirs", previewPort: "4000" };
    const { typed, notes } = mergeTyped(TYPED, mine, newest);
    expect(typed).toEqual({ ...mine, previewPort: "4000" });
    expect(notes).toEqual({ checkCommand: "Changed in the meantime. It now says: make theirs" });
    expect(mergeTyped(TYPED, newest, newest)).toEqual({ typed: newest, notes: {} });
  });
});

it("starts a new repo without anything that it would have to guess", () => {
  expect(Object.keys(readTyped(NO_SETTINGS).problems ?? {})).toEqual(["checkCommand"]);
});

it("reads the name of a repo, or its address", () => {
  const repo = { owner: "acme", name: "reading.list" };
  for (const typed of [
    ...["acme/reading.list", " acme/reading.list/ ", "https://github.com/acme/reading.list"],
    "https://github.com/acme/reading.list.git",
  ]) {
    expect(readRepoName(typed)).toEqual(repo);
  }
  for (const typed of ["", "acme", "acme/..", "../acme", "https://gitlab.com/a/b", "a/b/c"]) {
    expect(readRepoName(typed)).toBeNull();
  }
});

it("has an address for each repo", () => {
  expect(repoPath("acme/reading.list")).toBe("/repos/acme/reading.list");
  for (const id of ["acme/site", "sample-app", "a b/c?d#e%"]) {
    expect(repoIdOfPath(repoPath(id).split("/").slice(2))).toBe(id);
  }
  expect(repoIdOfPath(["%"])).toBeNull();
});
