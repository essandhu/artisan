"use client";

import type { BriefSource } from "@artisan/core";
import { useId, useState, type ReactNode } from "react";

import { Icon } from "../ui/icon.tsx";
import styles from "./activity.module.css";
import { ElementNote } from "./element-note.tsx";
import { Given } from "./given.tsx";
import { MessageForm } from "./message-form.tsx";
import type { Send } from "./run-screen.tsx";
import {
  messagingOf,
  type Attempt,
  type AttemptItem,
  type Check,
  type Lookup,
  type Message,
  type RunView,
  type Segment,
} from "./view.ts";
import {
  agentName,
  attemptStatus,
  formatClock,
  formatDuration,
  ESTIMATE_REASON,
  formatMoney,
  plural,
  workOf,
} from "./words.ts";

/** Everything the chart shows, in words and in order. */
export function Activity(props: {
  view: RunView;
  send: Send;
  /** What the brief was drafted from, once it is known. */
  sources: BriefSource[];
  uploadUrl?: ((id: string) => string) | undefined;
}) {
  const { view, send } = props;
  const latest = view.segments.findLast((segment) => segment.kind === "attempt");
  // Someone's own choice wins over opening only the latest agent.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  // Kept here, so that a half-written message outlives the form.
  const [draft, setDraft] = useState("");
  const { status } = view;
  const messaging = messagingOf(view);

  return (
    <section aria-labelledby="activity" className={styles.activity}>
      <h2 id="activity">Activity</h2>
      <ol>
        <li className={styles.segment}>
          <p className={styles.milestone}>
            <strong>You asked</strong>
          </p>
          <Given {...view.given} sources={props.sources} uploadUrl={props.uploadUrl} />
        </li>
        {view.segments.map((segment) => (
          <li key={segment.id} className={styles.segment}>
            {segment.kind === "attempt" ? (
              <AttemptEntry
                attempt={segment}
                isOpen={chosen[segment.id] ?? segment === latest}
                onToggle={(isOpen) => {
                  setChosen({ ...chosen, [segment.id]: isOpen });
                }}
              />
            ) : (
              <>
                <Milestone segment={segment} />
                <Messages messages={segment.messages} />
              </>
            )}
          </li>
        ))}
      </ol>
      {view.segments.length === 0 && <p className={styles.empty}>Getting ready to start.</p>}
      {messaging !== "over" && (
        <div className={styles.form}>
          <MessageForm
            label={status === "paused" ? "Add a message for when it resumes" : "Message the agent"}
            placeholder="Tell it what to change"
            canSend={messaging === "open"}
            text={draft}
            setText={setDraft}
            send={send}
          />
        </div>
      )}
    </section>
  );
}

function AttemptEntry(props: {
  attempt: Attempt;
  isOpen: boolean;
  onToggle: (isOpen: boolean) => void;
}) {
  const { attempt, isOpen } = props;
  const id = useId();
  const actions = attempt.items.filter((item) => item.kind === "action").length;
  return (
    <>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={isOpen}
        aria-controls={id}
        onClick={() => {
          props.onToggle(!isOpen);
        }}
      >
        <Icon name="more" />
        <strong>{agentName(attempt)}</strong>
        <span>
          {attemptStatus(attempt)}, {plural(actions, "action")}
        </span>
      </button>
      <ol id={id} className={styles.items} hidden={!isOpen}>
        {attempt.items.map((item) => (
          <Item key={`${item.kind}-${item.id}`} item={item} />
        ))}
      </ol>
    </>
  );
}

function Row({ at, children }: { at: number; children: ReactNode }) {
  return (
    <li className={styles.row}>
      <time dateTime={new Date(at).toISOString()}>{formatClock(at)}</time>
      {children}
    </li>
  );
}

function Item({ item }: { item: AttemptItem }) {
  if (item.kind === "message") return <MessageRow message={item} />;
  if (item.kind === "text") {
    return (
      <Row at={item.at}>
        <p>{item.text.trim()}</p>
      </Row>
    );
  }
  if (item.kind === "lookup") return <LookupRow lookup={item} />;
  const state = item.isRunning ? "now" : (item.outcome ?? "ended");
  return (
    <Row at={item.from}>
      <div className={styles.action} data-state={state}>
        <span className={styles.square} data-work={workOf(item.does)} />
        <code>{item.summary}</code>
        <span className={styles.result}>
          {
            {
              now: "Now",
              error: "Error",
              ended: "Cut off",
              ok: formatDuration(item.to - item.from),
            }[state]
          }
        </span>
      </div>
    </Row>
  );
}

const LOOKUP_WORDS = { answered: "", not_found: "Not found", refused: "Refused", failed: "Failed" };

/** The answer and the titles were written by strangers, so they are only ever shown as text. */
function LookupRow({ lookup }: { lookup: Lookup }) {
  const { question, result, isRunning, estimateMicroUsd } = lookup;
  const words = result ? LOOKUP_WORDS[result.outcome] : isRunning ? "Now" : "Cut off";
  const pages = result && "pages" in result ? result.pages : [];
  return (
    <Row at={lookup.at}>
      <div className={styles.lookup}>
        <strong>Looked up</strong>
        {words !== "" && <span>{words}</span>}
        {estimateMicroUsd !== null ? (
          <span>Estimated {formatMoney(estimateMicroUsd)}</span>
        ) : (
          result &&
          "microUsd" in result &&
          result.microUsd > 0 && <span>{formatMoney(result.microUsd)}</span>
        )}
        <p>{question}</p>
        {result && "reason" in result && <p className={styles.reason}>{result.reason}</p>}
        {estimateMicroUsd !== null && <p className={styles.reason}>{ESTIMATE_REASON}</p>}
        {result?.outcome === "answered" && (
          <details>
            <summary>Answer</summary>
            <p>{result.answer}</p>
          </details>
        )}
        {pages.length > 0 && (
          <ul aria-label="Pages read">
            {pages.map(({ url }) => (
              <li key={url}>
                <a href={url} target="_blank" rel="noreferrer">
                  {url}
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Row>
  );
}

function MessageRow({ message }: { message: Message }) {
  return (
    <Row at={message.at}>
      <div className={styles.message}>
        <strong>You</strong>
        {!message.isDelivered && <span>Not read yet</span>}
        {message.element && <ElementNote element={message.element} />}
        <p>{message.text}</p>
      </div>
    </Row>
  );
}

function Messages({ messages }: { messages: Message[] }) {
  if (messages.length === 0) return null;
  return (
    <ol className={styles.items}>
      {messages.map((message) => (
        <MessageRow key={message.id} message={message} />
      ))}
    </ol>
  );
}

function Milestone({ segment }: { segment: Exclude<Segment, Attempt> }) {
  if (segment.kind === "check") return <CheckLine check={segment} />;
  const length = formatDuration(segment.to - segment.from);
  const text =
    segment.for === "approval"
      ? segment.endedBy
        ? "You approved the brief"
        : segment.isOpen
          ? "Waiting for approval"
          : "Stopped before approval"
      : segment.endedBy
        ? "Paused, then resumed"
        : "Paused";
  return (
    <p className={styles.milestone}>
      <strong>{text}</strong>
      <span>{segment.endedBy ? `after ${length}` : length}</span>
    </p>
  );
}

const CHECK_WORDS = {
  passed: "Checks passed",
  failed: "Checks failed",
  could_not_run: "Checks didn’t finish",
};

function CheckLine({ check }: { check: Check }) {
  const { result } = check;
  return (
    <p className={styles.milestone} data-result={result ?? "running"}>
      {(result === "passed" || result === "failed") && <Icon name={result} />}
      <strong>{result ? CHECK_WORDS[result] : "Checks running"}</strong>
      {check.isSentBack && <span>sent back to the agent</span>}
    </p>
  );
}
