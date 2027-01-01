"use client";

import { useState } from "react";

import { buttonClass } from "../ui/button.ts";
import { LimitsForm } from "./limits-form.tsx";
import styles from "./pause-ask.module.css";
import type { Send } from "./run-screen.tsx";
import type { BriefVersion } from "./source.ts";
import type { RunView } from "./view.ts";
import { LOOKUP_WARNING, needsOf, plural } from "./words.ts";

/** Lets a person start the work, once the brief that it is for is on the page. */
export function ApprovalPanel(props: {
  view: RunView;
  found: BriefVersion | null;
  /** Whether a change to the brief is open. Approving now would leave it out. */
  isEditing: boolean;
  send: Send;
}) {
  const { view, found, isEditing, send } = props;
  const [isHeld, setIsHeld] = useState(false);
  const { limits } = view.usage;
  const open = found?.brief.questions.length ?? 0;
  return (
    <section aria-label="Waiting for you" className={styles.panel}>
      <div className={styles.words}>
        <h2>Start the work?</h2>
        <p>
          {found ? "The agent gets this brief as its task." : "The brief is being loaded."}
          {open > 0 && ` ${plural(open, "question")} ${open === 1 ? "is" : "are"} still open.`}
        </p>
        <p>{LOOKUP_WARNING}</p>
      </div>
      {found && (
        <LimitsForm
          // New limits can also come from the usage panel.
          key={JSON.stringify(limits)}
          suggested={limits}
          usage={view.usage}
          fields={{ money: true, time: true, sandboxes: false }}
          labels={{ money: "Budget", time: "Minutes" }}
          check={needsOf("agent")}
          onSubmit={(chosen) => {
            setIsHeld(isEditing);
            if (isEditing) return;
            void send({ type: "approve", briefVersion: found.version, limits: chosen });
          }}
        >
          <button type="submit" className={buttonClass("ask")}>
            Approve and start
          </button>
          <p role="alert" className={styles.held}>
            {isHeld && isEditing && "Save or cancel your change to the brief first."}
          </p>
        </LimitsForm>
      )}
    </section>
  );
}
