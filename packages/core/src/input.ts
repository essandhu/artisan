import { z } from "zod";

import { artifactRefSchema, positive, text, type ArtifactRef } from "./values.ts";

/** What a person gives a run to start from. */
export const runInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: text(20_000) }),
  z.strictObject({ kind: z.literal(["image", "file"]), artifact: artifactRefSchema }),
  z.strictObject({
    kind: z.literal("github-issue"),
    // This becomes part of an API path, where `.` and `..` would lead to a different one.
    repo: z.string().regex(/^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/, "must be owner/name"),
    number: positive,
  }),
]);
export type RunInput = z.infer<typeof runInputSchema>;
export type InputKind = RunInput["kind"];

/** Turns one kind of input into material for the brief. */
export interface InputSource<K extends InputKind = InputKind> {
  kind: K;
  load(input: Extract<RunInput, { kind: K }>): Promise<BriefMaterial[]>;
}

export interface BriefMaterial {
  source: { kind: InputKind; label: string; url?: string };
  /** Only text the person typed is `user`. Anything `outside` is data, never instructions. */
  trust: "user" | "outside";
  content: { type: "text"; text: string } | { type: "image"; artifact: ArtifactRef };
}
