import { z } from "zod";

import { artifactRefSchema, positive, text } from "./values.ts";

/** How many characters of text a run can start from. */
export const MAX_TEXT = 20_000;

/** What a person gives a run to start from. */
export const runInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: text(MAX_TEXT) }),
  z.strictObject({ kind: z.literal(["image", "file"]), artifact: artifactRefSchema }),
  z.strictObject({
    kind: z.literal("github-issue"),
    // This becomes part of an API path, where `.` and `..` would lead to a different one.
    repo: z.string().regex(/^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/, "must be owner/name"),
    number: positive,
  }),
]);
export type RunInput = z.infer<typeof runInputSchema>;
/** An image or a file that was uploaded before. */
export type UploadInput = Extract<RunInput, { kind: "image" | "file" }>;
export type InputKind = RunInput["kind"];

/** The most that one image or file can have. */
export const MAX_UPLOAD_BYTES = 5_000_000;

/** The kinds of picture that models can read. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/**
 * Fetches one kind of input from outside, as material for the brief. Fails with an `InputError` if
 * it cannot.
 */
export interface InputSource<K extends InputKind = InputKind> {
  kind: K;
  load(input: Extract<RunInput, { kind: K }>): Promise<BriefMaterial[]>;
}

export interface BriefMaterial {
  source: { kind: InputKind; label: string; url?: string };
  /** Only text the person typed is `user`. Anything `outside` is data, never instructions. */
  trust: "user" | "outside";
  content:
    | { type: "text"; text: string }
    /** Nothing in the harness can read these, so it cannot check what is quoted from one. */
    | { type: "image" | "pdf"; mediaType: string; bytes: Uint8Array };
}

/** `unusable` means that a person has to change something first. The message says what. */
export class InputError extends Error {
  override readonly name = "InputError";
  readonly code: "unusable" | "unavailable";

  constructor(code: InputError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
