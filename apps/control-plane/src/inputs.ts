import { numbered, type NumberedMaterial, type RunInput } from "@artisan/core";

/** Only text that a person typed can be drafted from so far. Task 12b adds the others. */
export class UnsupportedInputError extends Error {
  override readonly name = "UnsupportedInputError";
}

type TextInput = Extract<RunInput, { kind: "text" }>;
const isText = (input: RunInput): input is TextInput => input.kind === "text";

export function requireSupported(inputs: RunInput[]): void {
  if (!inputs.every(isText)) {
    throw new UnsupportedInputError("Artisan can only start from typed text so far");
  }
}

/** What a run was given, in the order that its brief counts the sources in. */
export function toSources(inputs: RunInput[]): NumberedMaterial[] {
  requireSupported(inputs);
  return numbered(
    inputs.filter(isText).map(({ text }, i) => ({
      source: {
        kind: "text",
        label: i === 0 ? "What you typed" : `What you typed (${String(i + 1)})`,
      },
      trust: "user",
      content: { type: "text", text },
    })),
  );
}
