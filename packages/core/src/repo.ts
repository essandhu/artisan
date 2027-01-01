import { z } from "zod";

import type { RunInput } from "./input.ts";
import type { PauseReason } from "./events.ts";
import type { RunStatus } from "./run-state.ts";
import { text } from "./values.ts";

const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST = new RegExp(`^(?=.{1,253}$)(?:${label}\\.)+(?=[a-z])${label}$`);
/** The whole name of a host, such as `registry.npmjs.org`. An address or a number is none. */
export const isHostName = (name: string): boolean => HOST.test(name);

/** How many hosts or sites a repo can list. The API may not search more sites in one request. */
export const MAX_HOSTS = 64;
export const MAX_LOOKUPS = 100;
export const MAX_COMMAND = 2000;
const MAX_BRANCH = 200;

const command = text(MAX_COMMAND).refine((value) => value.trim() !== "", "must not be blank");
const hosts = z
  .array(z.string().refine(isHostName, "must be the name of a host, such as registry.npmjs.org"))
  .max(MAX_HOSTS);

/** What Git accepts as the name of a branch, without one that reads as an option. */
export const isBranchName = (name: string): boolean =>
  name.length <= MAX_BRANCH &&
  // eslint-disable-next-line no-control-regex
  /^[^\s~^:?*[\\\x00-\x20\x7f]+$/.test(name) &&
  !/^[-/]|\/$|\.$|\.\.|\/\/|@\{|^@$|(^|\/)\.|\.lock(\/|$)/.test(name);

export const repoSettingsSchema = z.strictObject({
  /** Work starts from this branch, and pull requests go to it. */
  defaultBranch: text(MAX_BRANCH).refine(isBranchName, "must be the name of a branch"),
  /** The harness runs it after the agent has finished, to see whether the work is good. */
  checkCommand: command,
  /** Starts the app and keeps running. Null for no preview. */
  preview: z.strictObject({ command, port: z.int().min(1).max(65_535) }).nullable(),
  /** What agents and the preview may reach. Checks may not, because they run code that an agent wrote. */
  allowedHosts: hosts,
  lookups: z.strictObject({
    sites: hosts,
    isWholeWeb: z.boolean(),
    /** How many questions each agent may ask. None turns lookups off. */
    perAttempt: z.int().min(0).max(MAX_LOOKUPS),
  }),
});
export type RepoSettings = z.infer<typeof repoSettingsSchema>;

/** A name on GitHub. It becomes part of addresses, where `.` and `..` would lead elsewhere. */
const githubName = z
  .string()
  .regex(/^(?!\.{1,2}$)[\w.-]{1,99}$/, "must be a name on GitHub, without a slash");
export const newRepoSchema = z.strictObject({
  owner: githubName,
  name: githubName,
  settings: repoSettingsSchema,
});
export type NewRepo = z.infer<typeof newRepoSchema>;

/** A repo with its settings, which count up a version with each change. */
export interface RepoDetails {
  id: string;
  owner: string;
  name: string;
  version: number;
  settings: RepoSettings;
}

/** A run as a list shows it. */
export interface RunSummary {
  id: string;
  repoId: string;
  /** Its full name, such as `acme/website`. */
  repo: string;
  title: string;
  status: RunStatus;
  requested: "pause" | "stop" | null;
  /** Why it is paused, if it is. */
  pause: PauseReason | null;
  pullRequest: { number: number; url: string } | null;
  createdAt: string;
  spentMicroUsd: number;
  limitMicroUsd: number;
}

export interface RunList {
  runs: RunSummary[];
  /** Whether there are older ones. */
  hasMore: boolean;
}

/** What all runs together have used in this calendar month (UTC), and may use. */
export interface MonthBudget {
  limitMicroUsd: number;
  spentMicroUsd: number;
  /** Held back for work that has not ended. */
  heldMicroUsd: number;
}

const MAX_TITLE = 120;
/** The first line that was typed, or the issue. Once there is a brief, it has a title of its own. */
export function titleOf(inputs: RunInput[]): string {
  for (const input of inputs) {
    if (input.kind !== "text") continue;
    const line = input.text.trim().split("\n")[0]?.trim() ?? "";
    if (line !== "") return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
  }
  const issue = inputs.find((input) => input.kind === "github-issue");
  return issue ? `Issue #${String(issue.number)} in ${issue.repo}` : "New run";
}
