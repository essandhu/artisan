import { z } from "zod";

/**
 * Text of limited length. Postgres cannot store the null character, or half of a character that
 * was cut in two, so both are refused here. Every string in an event must go through this or a
 * stricter pattern.
 */
export const text = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !value.includes("\0"), "must not contain a null character")
    .refine((value) => value.isWellFormed(), "must not contain half a character");

export const id = text(200);
export const count = z.int().nonnegative();
export const positive = z.int().positive();

/** Money in millionths of a dollar, so $1 is 1,000,000. Whole numbers do not drift when added. */
export const microUsd = count;

export const commitSchema = z
  .string()
  .regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, "must be a full hash");

/** A path inside the repo, such as `src/app.ts`. */
export const repoPathSchema = text(4096).refine(
  (path) => path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  "must be a plain path inside the repo",
);

/** What became of one file of the repo. */
export const fileChangeSchema = z.strictObject({
  path: repoPathSchema,
  change: z.enum(["added", "modified", "deleted"]),
});
export type FileChange = z.infer<typeof fileChangeSchema>;

/** Points to content kept in object storage, such as a log, an image or a transcript. */
export const artifactRefSchema = z.strictObject({ id, mediaType: text(200) });
export type ArtifactRef = z.infer<typeof artifactRefSchema>;
export type TranscriptRef = ArtifactRef;

export const limitsSchema = z.strictObject({
  microUsd: positive,
  minutes: positive,
  sandboxes: positive,
});
export type Limits = z.infer<typeof limitsSchema>;

/** The least a run must have left for more work to start. */
export const LEAST_ATTEMPT = { microUsd: 50_000, ms: 60_000 };

export const tokenCountsSchema = z.strictObject({
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
});
export type TokenCounts = z.infer<typeof tokenCountsSchema>;
