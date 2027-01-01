import { numbered, type BriefMaterial } from "@artisan/core";
import { expect, it } from "vitest";

import { sourcesText } from "../src/brief-text.ts";

const source = (
  kind: BriefMaterial["source"]["kind"],
  text: string,
  trust: BriefMaterial["trust"] = "outside",
): BriefMaterial => ({
  ...{ source: { kind, label: `a ${kind}` }, trust },
  content: { type: "text", text },
});
const given = (...material: BriefMaterial[]) =>
  sourcesText(numbered(material))
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { id: string; text: string; isCut?: boolean });

it("cuts files before issues, and issues before what the person typed", () => {
  const [file, issue, typed] = given(
    source("file", "f".repeat(60_000)),
    source("github-issue", "i".repeat(30_000)),
    source("text", "t".repeat(20_000), "user"),
  );
  expect(typed).toMatchObject({ id: "s3", text: "t".repeat(20_000) });
  expect(typed).not.toHaveProperty("isCut");
  expect(issue).toMatchObject({ id: "s2", text: "i".repeat(20_000), isCut: true });
  expect(file).toMatchObject({ id: "s1", text: "", isCut: true });
});
