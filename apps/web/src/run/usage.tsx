"use client";

import { useState } from "react";

import { buttonClass } from "../ui/button.ts";
import { LimitsForm } from "./limits-form.tsx";
import type { Send } from "./run-screen.tsx";
import styles from "./usage.module.css";
import type { RunView } from "./view.ts";
import { ESTIMATE_REASON, formatDuration, formatMoney, LOOKUP_WARNING } from "./words.ts";

export function UsagePanel({ view, send }: { view: RunView; send: Send }) {
  const { spentMicroUsd, estimateMicroUsd, workedMs, sandboxes, limits } = view.usage;
  const [isChanging, setIsChanging] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const isOver = view.status === "stopped" || view.status === "pull_request_open";
  const limitMs = limits.minutes * 60_000;

  return (
    <>
      <dl className={styles.meters}>
        <Meter
          label="Budget"
          used={formatMoney(spentMicroUsd)}
          limit={formatMoney(limits.microUsd)}
          share={spentMicroUsd / limits.microUsd}
        />
        <Meter
          label="Working time"
          used={formatDuration(workedMs)}
          limit={`${String(limits.minutes)}m`}
          share={workedMs / limitMs}
        />
        <Meter
          label="Sandboxes"
          used={String(sandboxes)}
          limit={String(limits.sandboxes)}
          share={sandboxes / limits.sandboxes}
        />
      </dl>
      {estimateMicroUsd > 0 && (
        <p className={styles.note}>
          {formatMoney(estimateMicroUsd)} of what counts is an estimate for a web lookup.{" "}
          {ESTIMATE_REASON}
        </p>
      )}
      <p className={styles.note}>{LOOKUP_WARNING}</p>
      {isChanging && !isOver ? (
        <LimitsForm
          suggested={limits}
          usage={view.usage}
          fields={{ money: true, time: true, sandboxes: true }}
          check="changed"
          takesFocus
          onSubmit={(changed) => {
            void send({ type: "change_limits", limits: changed }).then((isSent) => {
              if (!isSent) return;
              setIsChanging(false);
              setHasSaved(true);
            });
          }}
        >
          <p className={styles.note}>New limits apply from the next agent or check.</p>
          <button type="submit" className={buttonClass("accent")}>
            Save limits
          </button>
        </LimitsForm>
      ) : (
        !isOver && (
          <button
            type="button"
            className={buttonClass("outline")}
            // The form that had the focus has just gone.
            autoFocus={hasSaved}
            onClick={() => {
              setIsChanging(true);
            }}
          >
            Change limits
          </button>
        )
      )}
    </>
  );
}

function Meter(props: { label: string; used: string; limit: string; share: number }) {
  return (
    <div>
      <dt>{props.label}</dt>
      <dd>
        {props.used} of {props.limit}
      </dd>
      <dd aria-hidden="true" className={styles.bar}>
        <span style={{ width: `${String(Math.min(100, props.share * 100))}%` }} />
      </dd>
    </div>
  );
}
