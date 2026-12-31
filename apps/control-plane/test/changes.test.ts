import { expect, it } from "vitest";

import { readChanges, type Base } from "../src/code/changes.ts";

const LIMITS = { files: 5, bytes: 100 };
/** A repo with one file, a submodule and these links. */
const baseWith = (links: Record<string, string> = {}): Base => ({
  files: new Map([
    ...["README.md", "src/app.ts"].map((path) => [path, { mode: "100644", hash: "" }] as const),
    ["lib/theirs", { mode: "160000", hash: "" }],
    ...Object.keys(links).map((path) => [path, { mode: "120000", hash: "" }] as const),
  ]),
  links: new Map(Object.entries(links)),
});
const bytes = (path: string) => Buffer.from(path).toString("latin1");

/** What a sandbox prints for these files. */
function print(
  files: { path: string; mode?: string; content?: string }[],
  { deleted = [] as string[], extra = "" } = {},
) {
  const listed = files.map(({ path, mode = "100644", content = "" }) => ({
    path: bytes(path),
    mode,
    size: Buffer.byteLength(content),
  }));
  const contents = files.map(({ content = "" }) => content).join("");
  return Buffer.from(`${JSON.stringify({ files: listed, deleted })}\n${contents}${extra}`);
}
const read = (printed: Buffer, base = baseWith()) => readChanges(printed, base, LIMITS);
const link = (path: string, target: string) => print([{ path, mode: "120000", content: target }]);

it("reads changed and deleted files", () => {
  const printed = print(
    [
      { path: "ü.txt", content: "é\n" },
      { path: "run.sh", mode: "100755" },
    ],
    {
      deleted: ["README.md"],
    },
  );
  expect(read(printed)).toEqual([
    { path: "README.md", mode: null },
    { path: bytes("ü.txt"), mode: "100644", content: Buffer.from("é\n") },
    { path: "run.sh", mode: "100755", content: Buffer.alloc(0) },
  ]);
});

it.each([
  "../outside",
  "/etc/passwd",
  "a/../../b",
  "a//b",
  "./a",
  "",
  "a/",
  ".git/config",
  "sub/.git/hooks/pre-commit",
  ".GIT/config",
  ".git./config",
  ".git /config",
  "GIT~1/config",
  ".g\u200cit/config",
  ".git::$INDEX_ALLOCATION/config",
  ".git ::$INDEX_ALLOCATION/config",
  ".git.:x/config",
  "git~1 :x/config",
  ".git:a\nb/config",
  "..\\outside",
  "a\0b",
])("refuses the path %j", (path) => {
  expect(() => read(print([{ path }]))).toThrow("not allowed");
  expect(() => read(print([], { deleted: [bytes(path)] }))).toThrow("not allowed");
});

it("refuses a name that is not valid text", () => {
  const printed = Buffer.from(
    `${JSON.stringify({ files: [{ path: "\xff", mode: "100644", size: 0 }], deleted: [] })}\n`,
  );
  expect(() => read(printed)).toThrow("not allowed");
});

it.each([
  ["a", "/etc/passwd"],
  ["a", ".."],
  ["a", "../b"],
  ["src/a", "../../b"],
  // Leads outside if `here` is itself a link to a folder higher up.
  ["src/a", "here/../../b"],
  ["src/a", "./../../b"],
  ["a", ".git/config"],
  ["a", ".git ::$INDEX_ALLOCATION/config"],
  ["a", "C:\\Windows"],
  ["a", "..\\b"],
  ["a", ""],
])("refuses the link %s to %j", (path, target) => {
  expect(() => read(link(path, target))).toThrow("leads outside");
});

it.each([
  ["a", "README.md"],
  ["src/a", "../README.md"],
  ["src/deep/a", "../../lib"],
  ["src/a", "./app.ts"],
])("allows the link %s to %j", (path, target) => {
  expect(read(link(path, target))).toHaveLength(1);
});

it("refuses a link that leads outside through others", () => {
  const base = baseWith({ ext: "/etc", up: "src/deep/far", odd: "src/x/../../README.md" });
  for (const [path, target] of [
    ["a", "ext/passwd"],
    ["src/a", "../ext"],
  ] as const) {
    expect(() => read(link(path, target), base)).toThrow("leads outside");
  }
  // `odd` climbs two levels from `src/x`, so it matters how deep that is.
  expect(() => read(link("src/x", "../src/deep"), base)).not.toThrow();
  expect(() => read(link("src/x", "../lib/.."), base)).toThrow("leads outside");
  expect(() => read(link("src/x", ".."), base)).toThrow('leads outside the repo: "odd"');
  // What the repo already had stays, and so do links that lead in a circle.
  expect(read(link("a", "up/b"), base)).toHaveLength(1);
  expect(read(link("a", "a"), base)).toHaveLength(1);
});

it("is not kept busy by long links and names", () => {
  const limits = { files: 5000, bytes: 50_000_000 };
  const many = (target: (i: number) => string) =>
    print(
      Array.from({ length: 5000 }, (_, i) => ({
        ...{ path: `l${String(i)}`, mode: "120000", content: target(i) },
      })),
    );
  const long = "a/".repeat(2047);
  const slow = [
    many(() => long),
    // Each leads through the next.
    many((i) => `${"./".repeat(2000)}l${String(i + 1)}`),
  ];
  const begunAt = performance.now();
  for (const printed of slow) {
    expect(() => readChanges(printed, baseWith(), limits)).toThrow("too many or too long");
  }
  expect(() => read(print([{ path: `a${" ".repeat(4000)}b` }]))).toThrow("not allowed");
  expect(() => readChanges(link("a", "a/".repeat(1_000_000)), baseWith(), limits)).toThrow(
    "leads outside",
  );
  expect(performance.now() - begunAt).toBeLessThan(5000);
  expect(() => read(print([{ path: "a/".repeat(101) + "b" }]))).toThrow("not allowed");
  expect(() => read(link("a", `${"b".repeat(256)}/c`), baseWith())).toThrow();
});

it("refuses a file and a folder with the same name, which could hide a link", () => {
  const base = baseWith({ ext: "/etc" });
  const both = [
    { path: "a", mode: "120000", content: "src" },
    { path: "a/k", mode: "120000", content: "../ext/passwd" },
  ];
  expect(() => read(print(both), base)).toThrow("same name");
  expect(() => read(print([{ path: "README.md/a" }]))).toThrow("same name");
  expect(() => read(print([{ path: "src" }]))).toThrow("same name");
  expect(read(print([{ path: "src" }], { deleted: ["src/app.ts"] }))).toHaveLength(2);
  expect(read(print([{ path: "README.md/a" }], { deleted: ["README.md"] }))).toHaveLength(2);
});

it.each([".gitmodules", ".GITMODULES ", "GITMOD~1", "sub/.gitmodules"])(
  "refuses the link %j, with which git would refuse the commit",
  (path) => {
    expect(() => read(link(path, "README.md"))).toThrow("must not be a link");
    expect(read(print([{ path }]))).toHaveLength(1);
  },
);

it("refuses what does not add up", () => {
  const file = { path: "a", content: "abc" };
  expect(() => read(Buffer.from("not json\n"))).toThrow("did not say plainly");
  expect(() => read(Buffer.from("no line end"))).toThrow("did not say plainly");
  expect(() => read(print([{ path: "a", mode: "160000" }]))).toThrow("did not say plainly");
  expect(() => read(print([file]).subarray(0, -1))).toThrow("less than it said");
  expect(() => read(print([file], { extra: "d" }))).toThrow("more than it said");
  expect(() => read(print([file, file]))).toThrow("twice");
  expect(() => read(print([], { deleted: ["never.txt"] }))).toThrow("never there");
  expect(() => read(print([{ path: "lib/theirs/a" }]))).toThrow("submodule");
  expect(() => read(print([], { deleted: ["lib/theirs"] }))).toThrow("submodule");
  expect(() => read(print([{ path: "lib" }]))).toThrow("submodule");
});

it("refuses too many files and too much in them, and says where most are", () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ path: `node_modules/${String(i)}` }));
  expect(() => read(print(many))).toThrow(/6 files.*"node_modules"/);
  expect(() => read(print([{ path: "a", content: "x".repeat(101) }]))).toThrow("at most");
});
