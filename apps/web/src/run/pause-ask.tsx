"use client";

import type { Limits } from "@artisan/core";

import { buttonClass } from "../ui/button.ts";
import { LimitsForm } from "./limits-form.tsx";
import styles from "./pause-ask.module.css";
import type { Ask } from "./command-keys.ts";
import { workAhead, type RunView } from "./view.ts";
import { needsOf, type PauseAsk } from "./words.ts";

/** What a paused run needs before it can go on. */
export function PauseAskPanel(props: {
  ask: PauseAsk;
  view: RunView;
  send: (...asks: Ask[]) => Promise<void>;
}) {
  const { ask, view, send } = props;
  const resume = (limits: Limits | null) => {
    void send(...(limits ? [{ type: "change_limits", limits } as const] : []), {
      type: "resume",
    });
  };

  const button = (
    <button type="submit" className={buttonClass("ask")}>
      {ask.action}
    </button>
  );
  return (
    <section aria-label="Waiting for you" className={styles.panel}>
      <div className={styles.words}>
        <h2>{ask.title}</h2>
        <p>{ask.explanation}</p>
      </div>
      {ask.limits ? (
        <LimitsForm
          suggested={ask.limits}
          usage={view.usage}
          // The button already says that it allows more sandboxes.
          fields={{ ...ask.shortfall, sandboxes: false }}
          check={needsOf(workAhead(view))}
          neededMicroUsd={ask.neededMicroUsd}
          onSubmit={resume}
        >
          {button}
        </LimitsForm>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            resume(null);
          }}
        >
          {button}
        </form>
      )}
    </section>
  );
}
