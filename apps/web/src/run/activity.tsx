"use client";

import { useId, useRef, useState, type ReactNode } from "react";

import { buttonClass } from "../ui/button.ts";
import { Icon } from "../ui/icon.tsx";
import styles from "./activity.module.css";
import type { Send } from "./run-screen.tsx";
import type { Attempt, AttemptItem, Check, Message, RunView, Segment } from "./view.ts";
import { agentName, attemptStatus, formatClock, formatDuration, plural, workOf } from "./words.ts";

/** Everything the chart shows, in words and in order. */
export function Activity({ view, send }: { view: RunView; send: Send }) {
  const latest = view.segments.findLast((segment) => segment.kind === "attempt");
  // Someone's own choice wins over opening only the latest agent.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const canMessage =
    view.requested !== "stop" && (view.status === "running" || view.status === "paused");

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
      {canMessage && <MessageForm isPaused={view.status === "paused"} send={send} />}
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
        <p>{item.text}</p>
      </Row>
    );
  }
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

function MessageForm({ isPaused, send }: { isPaused: boolean; send: Send }) {
  const [text, setText] = useState("");
  const [isSending, setIsSending] = useState(false);
  /** Kept until the message is accepted, so that trying again cannot send it twice. */
  const messageId = useRef<string | null>(null);

  const submit = async () => {
    const message = text.trim();
    if (message === "" || isSending) return;
    setIsSending(true);
    messageId.current ??= crypto.randomUUID();
    const isSent = await send({ type: "steer", messageId: messageId.current, text: message });
    setIsSending(false);
    if (!isSent) return;
    messageId.current = null;
    setText("");
  };

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="message">
        {isPaused ? "Add a message for when it resumes" : "Message the agent"}
      </label>
      <div>
        <textarea
          id="message"
          rows={1}
          maxLength={20_000}
          placeholder="Tell it what to change"
          value={text}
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
        <button type="submit" className={buttonClass("accent")}>
          Send
        </button>
      </div>
    </form>
  );
}
