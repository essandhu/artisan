import { expect, it } from "vitest";

import { pickAnswerSchema } from "@artisan/core";

const answer = (element: object, change: object = {}) => ({
  ...{ type: "artisan-picked", id: "1", box: { x: -5, y: 2.5, width: 10, height: 0 } },
  element: { tag: "button", page: "/", ...element },
  ...change,
});
const elementOf = (element: object) => pickAnswerSchema.parse(answer(element)).element;

it("turns a place in the sandbox into a file of the repo", () => {
  expect(elementOf({ path: "/workspace/apps/web/src/app.tsx", line: 3 })).toEqual({
    ...{ tag: "button", page: "/", file: "apps/web/src/app.tsx", line: 3 },
  });
});

it("leaves out a file that is not in the repo, and its line", () => {
  for (const path of ["/etc/passwd", "/workspace/../etc/passwd", "/workspace/", "src/app.tsx"]) {
    expect(elementOf({ path, line: 3 }), path).toEqual({ tag: "button", page: "/" });
  }
});

it("refuses an answer in another form", () => {
  const box = { x: 0, y: 0, width: 1, height: 1 };
  for (const change of [
    { type: "other" },
    { box: { ...box, width: -1 } },
    { box: { ...box, x: NaN } },
    { box: { ...box, y: "1" } },
    { extra: 1 },
  ]) {
    expect(pickAnswerSchema.safeParse(answer({}, change)).success, JSON.stringify(change)).toBe(
      false,
    );
  }
  expect(pickAnswerSchema.safeParse(answer({ text: "a".repeat(201) })).success).toBe(false);
});
