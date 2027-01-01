"use client";

import type { Limits } from "@artisan/core";
import { useRef } from "react";

import { useLoaded } from "../api/use-loaded.ts";
import { buttonClass } from "../ui/button.ts";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import { LimitsForm } from "./limits-form.tsx";
import styles from "./pause-ask.module.css";
import type { Ask } from "./command-keys.ts";
import { workAhead, type RunView } from "./view.ts";
import type { RunSource } from "./source.ts";
import { needsOf, pauseAskOf } from "./words.ts";

const REFRESH_MS = 5000;

/** What a paused run needs before it can go on. */
export function PauseAskPanel(props: {
  view: RunView;
  source: RunSource;
  send: (...asks: Ask[]) => Promise<void>;
}) {
  const { view, source, send } = props;
  const isOfMonth = view.pause?.reason === "month_limit";
  // Other runs go on spending, and someone may raise it elsewhere.
  const { value: month } = useLoaded(
    async () => (isOfMonth ? ((await source.readMonth?.()) ?? null) : null),
    isOfMonth ? { everyMs: REFRESH_MS } : {},
  );
  const ask = pauseAskOf(view, month);
  const heading = useRef<HTMLHeadingElement>(null);
  useKeptFocus(heading);
  if (!ask) return null;
  const resume = (limits: Limits | null, monthMicroUsd: number | null) => {
    void send(
      ...(monthMicroUsd === null
        ? []
        : [{ type: "change_month_limit", microUsd: monthMicroUsd } as const]),
      ...(limits ? [{ type: "change_limits", limits } as const] : []),
      { type: "resume" },
    );
  };

  const button = (
    <button type="submit" className={buttonClass("ask")}>
      {ask.action}
    </button>
  );
  return (
    <section aria-label="Waiting for you" className={styles.panel}>
      <div className={styles.words}>
        <h2 ref={heading} tabIndex={-1}>
          {ask.title}
        </h2>
        <p>{ask.explanation}</p>
      </div>
      {ask.limits || ask.month ? (
        <LimitsForm
          suggested={ask.limits ?? view.usage.limits}
          month={ask.month}
          usage={view.usage}
          // The button already says that it allows more sandboxes.
          fields={{ ...ask.shortfall, sandboxes: false }}
          check={needsOf(workAhead(view))}
          neededMicroUsd={ask.neededMicroUsd}
          onSubmit={(limits, monthMicroUsd) => {
            resume(ask.limits && limits, monthMicroUsd);
          }}
        >
          {button}
        </LimitsForm>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            resume(null, null);
          }}
        >
          {button}
        </form>
      )}
    </section>
  );
}
