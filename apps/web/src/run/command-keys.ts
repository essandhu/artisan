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
  /**
   * Only the last command of each type. An older one is not a repeat: setting $2, $3 and then $2
   * again must end at $2, even if the page has heard of none of it yet.
   */
  readonly #last = new Map<Ask["type"], { id: string; key: string }>();

  addTo(ask: Ask, events: RunEvent[]): RunCommand {
    // A message has an id of its own, because the same words can be meant twice.
    if (ask.type === "steer") return ask;
    // New limits do not move a run, but they do decide whether setting them again is a repeat.
    const moved = events.findLast(
      ({ type }) =>
        type.startsWith("run.") && (type !== "run.limits_changed" || ask.type === "change_limits"),
    );
    const id = `${String(moved?.seq)} ${JSON.stringify(ask)}`;
    const last = this.#last.get(ask.type);
    const key = last?.id === id ? last.key : newKey();
    this.#last.set(ask.type, { id, key });
    return { ...ask, key };
  }

  /**
   * Says that a command took effect. A run hears nothing of the monthly limit, which others can
   * change too, so sending the same one later has to count as new.
   */
  accepted(command: RunCommand): void {
    if (command.type !== "change_month_limit") return;
    if (this.#last.get(command.type)?.key === command.key) this.#last.delete(command.type);
  }
}
