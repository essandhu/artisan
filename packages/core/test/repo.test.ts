import { isBranchName, isHostName, newRepoSchema, type NewRepo } from "@artisan/core";
import { describe, expect, it } from "vitest";

describe("a repo's settings", () => {
  it.each(["registry.npmjs.org", "react.dev", "a-b.example.co", "xn--bcher-kva.example"])(
    "takes %s as a host",
    (name) => {
      expect(isHostName(name)).toBe(true);
    },
  );
  it.each([
    ...["", "localhost", "127.0.0.1", "10.1", "0x7f.1", "react.dev/learn", "react.dev:443"],
    ...["https://react.dev", "*.react.dev", "react.dev.", ".dev", "-a.dev", "a b.dev", "React.dev"],
    `${"a".repeat(64)}.dev`,
  ])("does not take %j as a host", (name) => {
    expect(isHostName(name)).toBe(false);
  });

  it.each(["main", "release/2", "feature/a-b_c.d", "v1.0"])("takes %s as a branch", (name) => {
    expect(isBranchName(name)).toBe(true);
  });
  it.each([
    ...["", "-x", "--upload-pack=x", "a b", "a..b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b"],
    ...["/a", "a/", "a//b", ".a", "a/.b", "a.", "a.lock", "a.lock/b", "@", "a@{1}", "a\u0000b"],
  ])("does not take %j as a branch", (name) => {
    expect(isBranchName(name)).toBe(false);
  });

  it("takes only names that stay within an address", () => {
    const repo: NewRepo = {
      ...{ owner: "acme", name: "site" },
      settings: {
        ...{ defaultBranch: "main", checkCommand: "pnpm check", preview: null, allowedHosts: [] },
        lookups: { sites: [], isWholeWeb: false, perAttempt: 0 },
      },
    };
    const takes = (name: string) => newRepoSchema.safeParse({ ...repo, name }).success;
    expect([takes("site"), takes("reading.list"), takes(".github")]).toEqual([true, true, true]);
    expect([takes("."), takes(".."), takes("a/b"), takes("a?b"), takes("")]).toEqual(
      Array.from({ length: 5 }, () => false),
    );
  });
});
