import {
  InputError,
  type BriefDraft,
  type BriefWriter,
  type InputSource,
  type NumberedMaterial,
  type PreparedDraft,
} from "@artisan/core";

/** For programs that do not reach GitHub. */
export const noIssues: InputSource<"github-issue"> = {
  kind: "github-issue",
  load: () => Promise.reject(new InputError("unusable", "This program cannot read issues.")),
};

/** Makes a brief of what was typed, as it stands. It asks no model, so it costs nothing. */
export class PlainBriefWriter implements BriefWriter {
  readonly model = "none";
  readonly maxMicroUsd = 0;
  readonly #wait: () => Promise<unknown>;
  readonly #draft: typeof plainDraft;

  /** `wait` passes the time that a model would take. */
  constructor(wait: () => Promise<unknown> = () => Promise.resolve(), draft = plainDraft) {
    this.#wait = wait;
    this.#draft = draft;
  }

  prepare(sources: NumberedMaterial[]): Promise<PreparedDraft> {
    return Promise.resolve({
      ...{ isReady: true, maxMicroUsd: 0 },
      send: async () => {
        await this.#wait();
        return { outcome: "drafted", draft: this.#draft(sources), cost: { microUsd: 0 } };
      },
    });
  }
}

/** The first line becomes the title. */
export function plainDraft(sources: NumberedMaterial[]): BriefDraft {
  const [first] = sources;
  const content = first?.content;
  const text = content?.type === "text" ? content.text : (first?.source.label ?? "");
  const quote = content?.type === "text" ? text.slice(0, 1000) : "";
  return {
    title: text.split("\n")[0] ?? "",
    goal: { text, source: first?.id ?? "", quote },
    ...{ constraints: [], criteria: [], references: [], questions: [] },
  };
}
