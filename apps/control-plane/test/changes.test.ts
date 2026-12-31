import { expect, it } from "vitest";

import { readChanges } from "../src/code/changes.ts";

const LIMITS = { files: 5, bytes: 100 };
const BASE = new Map([
  ["README.md", { mode: "100644" }],
  ["src/app.ts", { mode: "100644" }],
  ["lib/theirs", { mode: "160000" }],
]);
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
const read = (printed: Buffer) => readChanges(printed, BASE, LIMITS);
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
});

it("refuses too many files and too much in them, and says where most are", () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ path: `node_modules/${String(i)}` }));
  expect(() => read(print(many))).toThrow(/6 files.*"node_modules"/);
  expect(() => read(print([{ path: "a", content: "x".repeat(101) }]))).toThrow("at most");
});
