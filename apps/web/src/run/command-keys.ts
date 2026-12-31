import type { RunEvent } from "@artisan/core";

import { newKey } from "./new-key.ts";
import type { RunCommand } from "./source.ts";

/** What a person asks for with a button. The screen adds the key. */
export type Ask = RunCommand extends infer C
  ? C extends { key: string }
    ? Omit<C, "key">
    : C
  : never;

/**
 * Gives the same key to a command that is sent again before the run has moved, such as by a double
 * click or after a lost answer, so that it takes effect once. Later, the same command is a new one.
 */
export class CommandKeys {
  readonly #keys = new Map<string, string>();

  addTo(ask: Ask, events: RunEvent[]): RunCommand {
    // A message has an id of its own, because the same words can be meant twice.
    if (ask.type === "steer") return ask;
    // New limits do not move a run, but they do decide whether setting them again is a repeat.
    const moved = events.findLast(
      ({ type }) =>
        type.startsWith("run.") && (type !== "run.limits_changed" || ask.type === "change_limits"),
    );
    const id = `${String(moved?.seq)} ${JSON.stringify(ask)}`;
    const key = this.#keys.get(id) ?? newKey();
    this.#keys.set(id, key);
    return { ...ask, key };
  }
}
