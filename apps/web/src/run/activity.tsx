"use client";

import { useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";

import { buttonClass } from "../ui/button.ts";
import { Icon } from "../ui/icon.tsx";
import { newKey } from "./new-key.ts";
import styles from "./activity.module.css";
import type { Send } from "./run-screen.tsx";
import type { Attempt, AttemptItem, Check, Lookup, Message, RunView, Segment } from "./view.ts";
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
export function Activity({ view, send }: { view: RunView; send: Send }) {
  const latest = view.segments.findLast((segment) => segment.kind === "attempt");
  // Someone's own choice wins over opening only the latest agent.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  // Kept here, so that a half-written message outlives the form.
  const [draft, setDraft] = useState("");
  const { status, requested } = view;
  const canMessage = status === "running" || status === "paused";
  // It stays during the checks, because the work may be sent back to the agent.
  const hasForm = requested !== "stop" && (canMessage || status === "checking");

  return (
    <section aria-labelledby="activity" className={styles.activity}>
      <h2 id="activity">Activity</h2>
      {view.segments.length === 0 && <p className={styles.empty}>Getting ready to start.</p>}
      <ol>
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
      {hasForm && (
        <MessageForm
          label={status === "paused" ? "Add a message for when it resumes" : "Message the agent"}
          canSend={canMessage}
          text={draft}
          setText={setDraft}
          send={send}
        />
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

function MessageForm(props: {
  label: string;
  canSend: boolean;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  send: Send;
}) {
  const { canSend, text, setText, send } = props;
  const noteId = useId();
  const [isSending, setIsSending] = useState(false);
  /** Kept until the message is accepted, so that trying again cannot send it twice. */
  const messageId = useRef<string | null>(null);

  const submit = async () => {
    const message = text.trim();
    if (message === "" || isSending || !canSend) return;
    setIsSending(true);
    messageId.current ??= newKey();
    const isSent = await send({ type: "steer", messageId: messageId.current, text: message });
    setIsSending(false);
    if (!isSent) return;
    messageId.current = null;
    // More may have been typed since, and only what was sent may go.
    setText((now) => (now.startsWith(text) ? now.slice(text.length).trimStart() : now));
  };

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="message">{props.label}</label>
      {!canSend && <p id={noteId}>You can send this if the work goes back to the agent.</p>}
      <div>
        <textarea
          id="message"
          rows={1}
          maxLength={20_000}
          placeholder="Tell it what to change"
          value={text}
          aria-describedby={canSend ? undefined : noteId}
          onChange={(event) => {
            setText(event.target.value);
            // Different words are a different message.
            messageId.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit();
          }}
        />
        <button type="submit" className={buttonClass("accent")} disabled={!canSend}>
          Send
        </button>
      </div>
    </form>
  );
}
