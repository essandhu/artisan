import type { RepoSummary } from "@artisan/core";

/** Where agents of this repo may look things up, in a few words. */
export function lookupsOf({ lookups }: RepoSummary): string {
  if (!lookups) return "Off for this repo";
  if (lookups.isWholeWeb) return "The whole web, for this repo";
  const { length } = lookups.sites;
  return `Only the ${length === 1 ? "site" : `${String(length)} sites`} listed for this repo`;
}

/** The same beside the repo's name. */
export function lookupsInList({ lookups }: RepoSummary): string {
  if (!lookups) return "Web search is off";
  if (lookups.isWholeWeb) return "Web search on the whole web";
  const { length } = lookups.sites;
  return `Web search on ${length === 1 ? "1 site" : `${String(length)} sites`}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${String(bytes)} bytes`;
  return bytes < 999_500
    ? `${String(Math.round(bytes / 1000))} KB`
    : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

const ISSUE_LINK =
  /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d{0,8})(?:[/?#].*)?$/i;

/** Reads `41`, `#41` or the address of an issue. Says why if it cannot be used in this repo. */
export function readIssue(
  typed: string,
  { owner, name }: RepoSummary,
): { number: number } | { problem: string } {
  const text = typed.trim();
  const plain = /^#?([1-9]\d{0,8})$/.exec(text);
  if (plain) return { number: Number(plain[1]) };
  const link = ISSUE_LINK.exec(text);
  if (!link) return { problem: "Enter the issue’s number, such as 41, or its address on GitHub." };
  const repo = `${owner}/${name}`;
  // GitHub does not tell capital letters from small ones in names.
  if (link[1]?.toLowerCase() !== repo.toLowerCase()) {
    return {
      problem: `That issue is in ${String(link[1])}. A run can only use issues of ${repo}.`,
    };
  }
  return { number: Number(link[2]) };
}
