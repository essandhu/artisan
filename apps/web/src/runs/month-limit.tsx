"use client";

import type { ApiAddresses, MonthBudget } from "@artisan/core";
import { useId, useRef, useState } from "react";

import { whyNotSent } from "../api/request.ts";
import { useLoaded } from "../api/use-loaded.ts";
import { newKey } from "../run/new-key.ts";
import { formatMoney, parseMoney } from "../run/words.ts";
import rows from "../start/start-form.module.css";
import { buttonClass } from "../ui/button.ts";
import { changeMonthLimit, readMonth } from "./runs-api.ts";

const REFRESH_MS = 5000;

/** What all runs together may spend in a month, with a control to change it. */
export function MonthLimit({ api }: { api: ApiAddresses }) {
  const [changes, setChanges] = useState(0);
  const { value: month } = useLoaded(() => readMonth(api), {
    ...{ what: String(changes), everyMs: REFRESH_MS },
  });
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  /** Null while it is what the control plane says. */
  const [typed, setTyped] = useState<string | null>(null);
  /** What was known when a new limit was saved. It is old then. */
  const [savedOver, setSavedOver] = useState<MonthBudget | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  /** Kept until it is accepted, so that a lost answer cannot undo a newer limit. */
  const sent = useRef<{ key: string; microUsd: number } | null>(null);
  if (!month) return null;
  // Once it is saved and read again, the field follows the control plane, whatever it says by then.
  if (savedOver !== null && savedOver !== month) {
    setSavedOver(null);
    setTyped(null);
  }

  const { limitMicroUsd, spentMicroUsd, heldMicroUsd } = month;
  const used = spentMicroUsd + heldMicroUsd;
  const save = async () => {
    if (isSaving) return;
    const microUsd = parseMoney(typed ?? formatMoney(limitMicroUsd));
    setSaid("");
    if (microUsd === null || microUsd === 0) {
      setProblem("Enter the limit as an amount above zero, such as $50.");
      field.current?.focus();
      return;
    }
    setProblem(null);
    setIsSaving(true);
    if (sent.current?.microUsd !== microUsd) sent.current = { key: newKey(), microUsd };
    try {
      await changeMonthLimit(api, sent.current.key, microUsd);
      sent.current = null;
      // A repeat of a save whose answer was lost changes nothing, so this may not be the limit now.
      const now = (await readMonth(api).catch(() => null))?.limitMicroUsd ?? microUsd;
      setTyped(formatMoney(now));
      setSavedOver(month);
      setSaid(
        now !== microUsd
          ? `Someone else has changed the limit since. It is ${formatMoney(now)} now.`
          : now > used
            ? "Saved."
            : "Saved. That much is used already, so agents pause and no run can start until it’s raised.",
      );
      setChanges((now) => now + 1);
    } catch (error) {
      setProblem(whyNotSent(error));
    }
    setIsSaving(false);
  };

  return (
    <section aria-labelledby={`${id}-month`} className={rows.section}>
      <h2 id={`${id}-month`}>This month</h2>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className={rows.row}>
          <div>
            <label htmlFor={`${id}-limit`} className={rows.name}>
              Monthly limit for all runs
            </label>
            <p id={`${id}-about`} className={rows.about}>
              {formatMoney(spentMicroUsd)} of {formatMoney(limitMicroUsd)} is spent
              {heldMicroUsd > 0 &&
                `, and ${formatMoney(heldMicroUsd)} is held back for requests that may still cost that much`}
              . A month starts on the 1st, in UTC.
            </p>
          </div>
          <div className={rows.buttons}>
            <input
              ref={field}
              id={`${id}-limit`}
              data-wide
              value={typed ?? formatMoney(limitMicroUsd)}
              inputMode="decimal"
              autoComplete="off"
              readOnly={isSaving}
              aria-invalid={problem !== null}
              aria-describedby={`${id}-problem ${id}-about`}
              onChange={(event) => {
                setTyped(event.target.value);
                setSavedOver(null);
                setProblem(null);
                setSaid("");
              }}
            />
            <button type="submit" className={buttonClass("outline")} aria-disabled={isSaving}>
              {isSaving ? "Saving" : "Save limit"}
            </button>
          </div>
        </div>
        <p id={`${id}-problem`} role="alert" className={rows.problem}>
          {problem}
        </p>
        <p role="status" className={rows.about}>
          {said}
        </p>
      </form>
    </section>
  );
}
