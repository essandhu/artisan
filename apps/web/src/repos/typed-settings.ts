import {
  isBranchName,
  isHostName,
  MAX_COMMAND,
  MAX_HOSTS,
  MAX_LOOKUPS,
  type RepoSettings,
} from "@artisan/core";

import { tooLong } from "../run/words.ts";

/** The settings as the form has them: what a person typed, right or not. */
export interface TypedSettings {
  defaultBranch: string;
  checkCommand: string;
  previewCommand: string;
  previewPort: string;
  /** One on each line. */
  allowedHosts: string;
  web: "nothing" | "listed" | "whole";
  sites: string;
  perAttempt: string;
}
/** What to say beside some of the fields. */
export type Notes = Partial<Record<keyof TypedSettings, string>>;

const QUESTIONS = 10;
export const NO_SETTINGS: TypedSettings = {
  ...{ defaultBranch: "main", checkCommand: "", previewCommand: "", previewPort: "" },
  ...{ allowedHosts: "", web: "nothing", sites: "", perAttempt: String(QUESTIONS) },
};

export function typedFrom(settings: RepoSettings): TypedSettings {
  const { preview, lookups } = settings;
  const isOff = lookups.perAttempt === 0 || (!lookups.isWholeWeb && lookups.sites.length === 0);
  return {
    defaultBranch: settings.defaultBranch,
    checkCommand: settings.checkCommand,
    previewCommand: preview?.command ?? "",
    previewPort: preview ? String(preview.port) : "",
    allowedHosts: settings.allowedHosts.join("\n"),
    web: isOff ? "nothing" : lookups.isWholeWeb ? "whole" : "listed",
    sites: lookups.sites.join("\n"),
    perAttempt: String(lookups.perAttempt || QUESTIONS),
  };
}

const countOf = (typed: string, most: number): number | null => {
  const count = /^\s*[1-9]\d{0,5}\s*$/.test(typed) ? Number(typed) : null;
  return count !== null && count <= most ? count : null;
};

/**
 * Takes an address too, as long as it names no page: a whole site is what gets allowed. Gives every
 * host that it could read, also when there is a problem.
 */
function readHosts(typed: string, what: string): { hosts: string[]; problem: string | null } {
  const hosts = new Set<string>();
  let problem: string | null = null;
  for (const word of typed.split(/[\s,]+/)) {
    const host = word
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "");
    if (host === "") continue;
    if (!isHostName(host)) {
      const shown = word.length > 60 ? `${word.slice(0, 59)}…` : word;
      problem ??= `“${shown}” can’t be used. Enter only the name of ${what}, without a path or a port.`;
      continue;
    }
    hosts.add(host);
  }
  if (hosts.size > MAX_HOSTS) {
    problem ??= `There are ${String(hosts.size)}. There can be up to ${String(MAX_HOSTS)}.`;
  }
  return { hosts: [...hosts], problem };
}

/**
 * Gives the settings, or says what is wrong in which field. What is wrong with the sites goes unsaid
 * while they are of no use, so then the saved ones stay, or else those that could be read.
 */
export function readTyped(
  typed: TypedSettings,
  saved?: RepoSettings,
): { settings: RepoSettings; problems: null } | { settings: null; problems: Notes } {
  const problems: Notes = {};
  const defaultBranch = typed.defaultBranch.trim();
  if (!isBranchName(defaultBranch))
    problems.defaultBranch = "Enter the name of a branch, such as main.";

  const checkCommand = typed.checkCommand.trim();
  const checkProblem =
    checkCommand === ""
      ? "Enter the command that checks the work, such as pnpm check."
      : tooLong("The command", checkCommand, MAX_COMMAND);
  if (checkProblem !== null) problems.checkCommand = checkProblem;

  const command = typed.previewCommand.trim();
  const commandProblem = tooLong("The command", command, MAX_COMMAND);
  if (commandProblem !== null) problems.previewCommand = commandProblem;
  const port = countOf(typed.previewPort, 65_535);
  if (command !== "" && port === null) {
    problems.previewPort = "Enter the port that the app listens on, such as 3000.";
  }

  const allowed = readHosts(typed.allowedHosts, "a host, such as registry.npmjs.org");
  if (allowed.problem !== null) problems.allowedHosts = allowed.problem;

  const sites = readHosts(typed.sites, "a site, such as react.dev");
  // The field is hidden otherwise, and what is in it is of no use.
  const isListed = typed.web === "listed";
  if (isListed && sites.problem !== null) problems.sites = sites.problem;
  else if (isListed && sites.hosts.length === 0) {
    problems.sites = "Enter at least one site, or choose another option above.";
  }
  const perAttempt = typed.web === "nothing" ? 0 : countOf(typed.perAttempt, MAX_LOOKUPS);
  if (perAttempt === null) {
    problems.perAttempt = `Enter a whole number from 1 to ${String(MAX_LOOKUPS)}.`;
  }

  if (Object.keys(problems).length > 0) return { settings: null, problems };
  return {
    problems: null,
    settings: {
      ...{ defaultBranch, checkCommand },
      preview: command === "" || port === null ? null : { command, port },
      allowedHosts: allowed.hosts,
      lookups: {
        sites:
          sites.problem === null
            ? sites.hosts
            : (saved?.lookups.sites ?? sites.hosts.slice(0, MAX_HOSTS)),
        isWholeWeb: typed.web === "whole",
        perAttempt: perAttempt ?? 0,
      },
    },
  };
}

const WEB = {
  nothing: "nothing",
  listed: "only the sites that are listed",
  whole: "the whole web",
};
const FIELDS = Object.keys(NO_SETTINGS) as (keyof TypedSettings)[];

/**
 * What to show once someone else has saved: their change, but this person's words wherever they
 * wrote some. The notes say what the other one saved where both changed the same setting.
 */
export function mergeTyped(
  from: TypedSettings,
  typed: TypedSettings,
  newest: TypedSettings,
): { typed: TypedSettings; notes: Notes } {
  const notes: Notes = {};
  const merged: TypedSettings = { ...newest };
  for (const field of FIELDS) {
    if (typed[field] === from[field] || typed[field] === newest[field]) continue;
    Object.assign(merged, { [field]: typed[field] });
    if (newest[field] === from[field]) continue;
    const now = field === "web" ? WEB[newest.web] : newest[field].replaceAll("\n", ", ");
    notes[field] = `Changed in the meantime. It now says: ${now || "nothing"}`;
  }
  return { typed: merged, notes };
}

export const isSame = (a: TypedSettings, b: TypedSettings): boolean =>
  FIELDS.every((field) => a[field] === b[field]);

const REPO = /^(?:https:\/\/github\.com\/)?([\w.-]{1,99})\/([\w.-]{1,99}?)(?:\.git)?\/?$/i;
/** Reads `acme/website`, or its address on GitHub. Null when it is neither. */
export function readRepoName(typed: string): { owner: string; name: string } | null {
  const [, owner = "", name = ""] = REPO.exec(typed.trim()) ?? [];
  const isDots = /^\.*$/;
  return isDots.test(owner) || isDots.test(name) ? null : { owner, name };
}
