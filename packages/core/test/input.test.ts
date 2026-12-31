import { describe, expect, it } from "vitest";

import { runInputSchema, type RunInput } from "@artisan/core";

const artifact = { id: "artifact-1", mediaType: "image/png" };
const issue = { kind: "github-issue", repo: "acme/app", number: 7 } as const;
const accepts = (input: unknown) => runInputSchema.safeParse(input).success;

const inputs: RunInput[] = [
  { kind: "text", text: "Add CSV export" },
  { kind: "image", artifact },
  { kind: "file", artifact: { id: "artifact-2", mediaType: "text/csv" } },
  issue,
];

describe.each(inputs)("a $kind input", (input) => {
  it("is accepted unchanged", () => {
    expect(runInputSchema.parse(input)).toEqual(input);
  });

  it("is rejected with a missing or an unknown field", () => {
    for (const field of Object.keys(input)) {
      expect(accepts({ ...input, [field]: undefined }), field).toBe(false);
    }
    expect(accepts({ ...input, extra: 1 })).toBe(false);
  });
});

it("rejects an unknown kind and empty text", () => {
  expect(accepts({ kind: "figma", text: "Add CSV export" })).toBe(false);
  expect(accepts({ kind: "text", text: "" })).toBe(false);
});

it.each(["image", "file"])("rejects a malformed artifact in a %s input", (kind) => {
  for (const change of [{ id: "" }, { mediaType: "" }, { mediaType: undefined }, { url: "x" }]) {
    expect(accepts({ kind, artifact: { ...artifact, ...change } }), JSON.stringify(change)).toBe(
      false,
    );
  }
  expect(accepts({ kind, artifact: "artifact-1" })).toBe(false);
});

describe("a GitHub issue's repo and number", () => {
  it.each(["acme/app", "a-b_c/my.app", "acme/.github", "acme/...", "acme/a..b"])(
    "accepts %j",
    (repo) => {
      expect(accepts({ ...issue, repo })).toBe(true);
    },
  );

  // A URL parser drops `.` and `..`, so these would reach a different API path.
  it.each([
    "acme/..",
    "acme/.",
    "../..",
    "../app",
    "./app",
    "a.b/app",
    "/app",
    "acme/",
    "acme",
    "",
    "acme/app/pulls",
    "acme/app?x=1",
    "acme/app#x",
    "acme/%2e%2e",
    "acme\\app",
    "acme/app\n",
    " acme/app",
  ])("rejects %j", (repo) => {
    expect(accepts({ ...issue, repo })).toBe(false);
  });

  it.each([0, -1, 1.5, "7"])("rejects the number %j", (number) => {
    expect(accepts({ ...issue, number })).toBe(false);
  });
});
