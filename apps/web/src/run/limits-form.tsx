"use client";

import type { Limits } from "@artisan/core";
import { useId, useState, type ReactNode } from "react";

import styles from "./limits-form.module.css";
import type { PerLimit } from "./words.ts";
import { formatMoney, parseMoney, problemWith, problemWithMonth } from "./words.ts";
import type { Usage } from "./view.ts";

export const parseCount = (typed: string): number | null =>
  /^\s*[1-9]\d{0,5}\s*$/.test(typed) ? Number(typed) : null;

/** Asks for the limits that `fields` names, starting from `suggested`. */
export function LimitsForm(props: {
  suggested: Limits;
  usage: Usage;
  fields: PerLimit;
  /** The limits that must leave room for more work. */
  check: PerLimit | "changed";
  /** What the budget must have left, if more than any new work needs. */
  neededMicroUsd?: number;
  /** Asks for a new monthly limit too, which must leave room for more work. */
  month?: { suggested: number; least: number } | null;
  /** What to call the two fields, if these are not new limits for a run that has some. */
  labels?: { money: string; time: string };
  /** For a form that replaces the button that opened it. */
  takesFocus?: boolean;
  children: ReactNode;
  onSubmit: (limits: Limits, monthMicroUsd: number | null) => void;
}) {
  const {
    suggested,
    fields,
    month = null,
    labels = { money: "New budget", time: "New time limit, in minutes" },
  } = props;
  const [money, setMoney] = useState(formatMoney(suggested.microUsd));
  /** Null until it is changed, because other runs can change what is suggested. */
  const [monthly, setMonthly] = useState<string | null>(null);
  const [minutes, setMinutes] = useState(String(suggested.minutes));
  const [sandboxes, setSandboxes] = useState(String(suggested.sandboxes));
  const [problem, setProblem] = useState<string | null>(null);
  const problemId = useId();

  const submit = () => {
    const limits = {
      // A limit that is not asked for keeps its exact value.
      microUsd:
        fields.money && money !== formatMoney(suggested.microUsd)
          ? parseMoney(money)
          : suggested.microUsd,
      minutes: fields.time ? parseCount(minutes) : suggested.minutes,
      sandboxes: fields.sandboxes ? parseCount(sandboxes) : suggested.sandboxes,
    };
    const monthMicroUsd = month && (monthly === null ? month.suggested : parseMoney(monthly));
    const found =
      (month && problemWithMonth(monthMicroUsd, month.least)) ??
      problemWith(limits, props.usage, props.check, props.neededMicroUsd);
    setProblem(found);
    if (found === null) props.onSubmit(limits as Limits, monthMicroUsd);
  };

  const field = (
    label: string,
    value: string,
    change: (value: string) => void,
    isFirst = false,
  ) => (
    <label>
      {label}
      <input
        value={value}
        inputMode="decimal"
        autoComplete="off"
        autoFocus={isFirst && props.takesFocus === true}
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
      {month && field("New monthly limit", monthly ?? formatMoney(month.suggested), setMonthly)}
      {fields.money && field(labels.money, money, setMoney, true)}
      {fields.time && field(labels.time, minutes, setMinutes)}
      {fields.sandboxes && field("New sandbox limit", sandboxes, setSandboxes)}
      {props.children}
      <p id={problemId} role="alert" className={styles.problem}>
        {problem}
      </p>
    </form>
  );
}
