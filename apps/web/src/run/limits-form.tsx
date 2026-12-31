"use client";

import type { Limits } from "@artisan/core";
import { useId, useState, type ReactNode } from "react";

import styles from "./limits-form.module.css";
import type { Shortfall } from "./words.ts";
import { formatMoney, parseMoney, problemWith } from "./words.ts";
import type { Usage } from "./view.ts";

const parseCount = (typed: string): number | null =>
  /^\s*[1-9]\d{0,5}\s*$/.test(typed) ? Number(typed) : null;

/** Asks for the limits that `fields` names, starting from `suggested`. */
export function LimitsForm(props: {
  suggested: Limits;
  usage: Usage;
  fields: Shortfall;
  children: ReactNode;
  onSubmit: (limits: Limits) => void;
}) {
  const { suggested, fields } = props;
  const [money, setMoney] = useState(formatMoney(suggested.microUsd));
  const [minutes, setMinutes] = useState(String(suggested.minutes));
  const [sandboxes, setSandboxes] = useState(String(suggested.sandboxes));
  const [problem, setProblem] = useState<string | null>(null);
  const problemId = useId();

  const submit = () => {
    const limits = {
      // A limit that is not asked for keeps its exact value.
      microUsd: fields.money ? parseMoney(money) : suggested.microUsd,
      minutes: fields.time ? parseCount(minutes) : suggested.minutes,
      sandboxes: fields.sandboxes ? parseCount(sandboxes) : suggested.sandboxes,
    };
    const found = problemWith(limits, props.usage);
    setProblem(found);
    if (found === null) props.onSubmit(limits as Limits);
  };

  const field = (label: string, value: string, change: (value: string) => void) => (
    <label>
      {label}
      <input
        value={value}
        inputMode="decimal"
        autoComplete="off"
        aria-describedby={problem === null ? undefined : problemId}
        onChange={(event) => {
          change(event.target.value);
        }}
      />
    </label>
  );

  return (
    <form
      className={styles.form}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {fields.money && field("New budget", money, setMoney)}
      {fields.time && field("New time limit, in minutes", minutes, setMinutes)}
      {fields.sandboxes && field("New sandbox limit", sandboxes, setSandboxes)}
      {props.children}
      <p id={problemId} role="alert" className={styles.problem}>
        {problem}
      </p>
    </form>
  );
}
