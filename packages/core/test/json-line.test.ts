import { toLine } from "@artisan/core";
import { expect, it } from "vitest";

it("keeps a value on one line, whatever starts a new one in it", () => {
  const value = { text: "a\nb\r\nc\u0085d\u2028e\u2029f" };
  const line = toLine(value);
  expect(line).not.toMatch(/[\n\r\u0085\u2028\u2029]/);
  expect(JSON.parse(line)).toEqual(value);
});
