import { expect, it } from "vitest";

import { pickAnswerSchema } from "@artisan/core";

const box = { x: -5, y: 2.5, width: 10, height: 0 };
const answer = (element: object, found: object = {}) => ({
  ...{ type: "artisan-picked", id: "1" },
  found: { box, element: { tag: "button", page: "/", ...element }, ...found },
});
const elementOf = (element: object) => pickAnswerSchema.parse(answer(element)).found?.element;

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
  for (const change of [
    { box: { ...box, width: -1 } },
    { box: { ...box, x: NaN } },
    { box: { ...box, y: "1" } },
    { extra: 1 },
  ]) {
    expect(pickAnswerSchema.safeParse(answer({}, change)).success, JSON.stringify(change)).toBe(
      false,
    );
  }
  expect(pickAnswerSchema.safeParse({ ...answer({}), type: "other" }).success).toBe(false);
  expect(pickAnswerSchema.safeParse({ ...answer({}), extra: 1 }).success).toBe(false);
  expect(pickAnswerSchema.safeParse(answer({ text: "a".repeat(201) })).success).toBe(false);
});

it("takes the answer that nothing is there", () => {
  const nothing = { type: "artisan-picked", id: "1", found: null };
  expect(pickAnswerSchema.parse(nothing)).toEqual(nothing);
});
