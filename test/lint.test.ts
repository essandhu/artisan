import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { expect, it } from "vitest";

// These files do not exist, so the rules that need type information cannot run on them.
const eslint = new ESLint({
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  overrideConfig: tseslint.configs.disableTypeChecked,
});
const problems = async (filePath: string, code: string) => {
  const results = await eslint.lintText(code, { filePath });
  return results.flatMap((result) => result.messages.map((message) => message.message));
};

const source = "packages/core/src/a.ts";

// TypeScript accepts these, but Node cannot find the file when it runs the source.
it.each([
  'import { b } from "./b.js"; b();',
  'import "../b.js";',
  'import type { B } from "./b.js"; export const b: B = 1;',
  'export { b } from "./b.js";',
  'export * from "./b.mjs";',
  'await import("./b.jsx");',
])("refuses %s", async (code) => {
  expect(await problems(source, code)).toEqual([expect.stringContaining(".ts")]);
});

it.each([
  'import { b } from "./b.ts"; b();',
  'import { b } from "./b.js.ts"; b();',
  'import js from "some-package/index.js"; js();',
])("allows %s", async (code) => {
  expect(await problems(source, code)).toEqual([]);
});

const test = 'import { expect, it } from "vitest"; it("works", () => { expect(1).toBe(1); });';

// Vitest would skip these without saying so.
it.each([
  "packages/core/test/a.spec.ts",
  "packages/core/test/a.test.tsx",
  "packages/core/test/a.test.mts",
  "packages/core/test/a.tests.ts",
  "packages/core/src/a.test.ts",
  "packages/core/a.test.ts",
  "apps/web/src/a.ts",
  "test/a.spec.ts",
  "a.test.ts",
])("refuses a test in %s", async (filePath) => {
  expect(await problems(filePath, test)).toEqual([expect.stringContaining(".test.ts")]);
});

it.each(["packages/core/test/a.test.ts", "apps/web/test/deep/a.test.ts", "test/a.test.ts"])(
  "allows a test in %s",
  async (filePath) => {
    expect(await problems(filePath, test)).toEqual([]);
  },
);

it("allows a test helper to use hooks", async () => {
  const code = 'import { afterAll } from "vitest"; afterAll(() => undefined);';
  expect(await problems("packages/db/test/helper.ts", code)).toEqual([]);
});
