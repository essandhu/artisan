import type { BriefDraft, BriefWriter, NumberedMaterial, PreparedDraft } from "@artisan/core";

/** Makes a brief of what was typed, as it stands. It asks no model, so it costs nothing. */
export class PlainBriefWriter implements BriefWriter {
  readonly model = "none";
  readonly maxMicroUsd = 0;
  readonly #wait: () => Promise<unknown>;

  /** `wait` passes the time that a model would take. */
  constructor(wait: () => Promise<unknown> = () => Promise.resolve()) {
    this.#wait = wait;
  }

  prepare(sources: NumberedMaterial[]): Promise<PreparedDraft> {
    return Promise.resolve({
      ...{ isReady: true, maxMicroUsd: 0 },
      send: async () => {
        await this.#wait();
        return { outcome: "drafted", draft: plainDraft(sources), cost: { microUsd: 0 } };
      },
    });
  }
}

/** The first line becomes the title. */
export function plainDraft(sources: NumberedMaterial[]): BriefDraft {
  const [first] = sources;
  const text = first?.content.type === "text" ? first.content.text : "";
  const quote = text.slice(0, 1000);
  return {
    title: text.split("\n")[0] ?? "",
    goal: { text, source: first?.id ?? "", quote },
    ...{ constraints: [], criteria: [], references: [], questions: [] },
  };
}
