"use client";

import { buttonClass } from "../ui/button.ts";
import { newKey } from "./new-key.ts";
import styles from "./pause-ask.module.css";
import type { Send } from "./run-screen.tsx";
import type { RunView } from "./view.ts";
import { formatMoney, plural } from "./words.ts";

/** Lets a person start the work. Task 12 adds the brief itself, to read and to edit. */
export function ApprovalPanel({ view, send }: { view: RunView; send: Send }) {
  const { briefVersion } = view;
  const { limits } = view.usage;
  if (briefVersion === null) return null;
  return (
    <section aria-label="Waiting for you" className={styles.panel}>
      <div className={styles.words}>
        <h2>Start the work?</h2>
        <p>
          It can spend up to {formatMoney(limits.microUsd)} and work for up to{" "}
          {plural(limits.minutes, "minute")}.
        </p>
      </div>
      <button
        type="button"
        className={buttonClass("ask")}
        onClick={() => {
          void send({ type: "approve", key: newKey(), briefVersion, limits });
        }}
      >
        Approve and start
      </button>
    </section>
  );
}
