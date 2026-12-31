"use client";

import { useEffect, useRef, type CSSProperties, type ReactNode, type Ref } from "react";

import { Icon } from "../ui/icon.tsx";
import styles from "./chart.module.css";
import { actionsOf, type Action, type Message, type RunView, type Segment } from "./view.ts";
import { captionOf, formatDuration, phaseName, phasesAhead, workOf } from "./words.ts";

const ROWS = [
  { id: "you", label: "You" },
  { id: "read", label: "Read" },
  { id: "edit", label: "Edit" },
  { id: "run", label: "Run" },
  { id: "check", label: "Check" },
] as const;
type RowId = (typeof ROWS)[number]["id"];

/** Where the time runs left to right, and each kind of work has its own row. */
export function Chart({ view }: { view: RunView }) {
  const caption = captionOf(view);
  const scroller = useRef<HTMLDivElement>(null);
  const latest = useRef<HTMLDivElement>(null);
  const latestId = view.segments.at(-1)?.id;
  // On a narrow screen, keep the newest part in sight.
  const isDone = view.status === "pull_request_open";
  useEffect(() => {
    if (!scroller.current || !latest.current) return;
    if (isDone) {
      scroller.current.scrollLeft = scroller.current.scrollWidth;
      return;
    }
    const hidden =
      latest.current.getBoundingClientRect().right - scroller.current.getBoundingClientRect().right;
    if (hidden > 0) scroller.current.scrollLeft += hidden;
  }, [latestId, isDone]);

  const spans = view.segments.map((segment) => `${phaseName(segment)}, ${spanLength(segment)}`);
  return (
    <section aria-label="What happened, over time" className={styles.section}>
      <div className={styles.caption}>
        <p>{caption}</p>
        {actionsOf(view).some((action) => action.outcome === "error") && (
          <p className={styles.legend}>Returned an error</p>
        )}
      </div>
      <div
        ref={scroller}
        role="img"
        aria-label={`Timeline. ${[...spans, "The activity list below has the same steps"].join(". ")}.`}
        tabIndex={0}
        className={styles.scroller}
      >
        <div className={styles.chart}>
          <div className={styles.labels}>
            <div className={styles.head} />
            {ROWS.map(({ id, label }) => (
              <div key={id} className={styles.row} data-row={id}>
                {label}
              </div>
            ))}
          </div>
          {view.segments.map((segment, i) => (
            <Column
              key={segment.id}
              ref={segment.id === latestId ? latest : null}
              segment={segment}
              isFirst={i === 0}
            />
          ))}
          {isDone ? (
            <Ahead name="Pull request" note="Open" isDone />
          ) : (
            phasesAhead(view).map((name, i) => (
              <Ahead key={name} name={name} note={i === 0 ? "Next" : ""} />
            ))
          )}
        </div>
      </div>
    </section>
  );
}

function spanLength(segment: Segment): string {
  const length = formatDuration(segment.to - segment.from);
  if (segment.isOpen) return `${length} so far`;
  if (segment.kind === "attempt" && segment.outcome === "failed") return `Stopped, ${length}`;
  return length;
}

function Column({
  segment,
  isFirst,
  ref,
}: {
  segment: Segment;
  isFirst: boolean;
  ref: Ref<HTMLDivElement>;
}) {
  const length = Math.max(1, segment.to - segment.from);
  const place = (at: number) => ((at - segment.from) / length) * 100;
  const { kind } = segment;
  const state =
    segment.isOpen && kind !== "wait"
      ? "now"
      : kind === "attempt" && segment.outcome === "failed"
        ? "failed"
        : "past";

  const rows: Partial<Record<RowId, ReactNode>> = {};
  if (kind === "attempt") {
    const actions = segment.items.filter((item) => item.kind === "action");
    for (const work of ["read", "edit", "run"] as const) {
      rows[work] = actions
        .filter((action) => workOf(action.does) === work)
        .map((action) => (
          <Mark key={action.id} action={action} from={place(action.from)} to={place(action.to)} />
        ));
    }
  } else if (kind === "check") {
    rows.check = <CheckBar result={segment.result} />;
  }
  const messages: Message[] =
    kind === "attempt" ? segment.items.filter((item) => item.kind === "message") : segment.messages;
  rows.you = (
    <>
      {isFirst && <Chip at={0}>Asked</Chip>}
      {messages.map((message) => (
        <Chip key={message.id} at={place(message.at)} title={message.text}>
          Your message
        </Chip>
      ))}
      {kind === "wait" && segment.endedBy && messages.length === 0 && (
        <Chip at={0}>{segment.endedBy === "approved" ? "Approved" : "Resumed"}</Chip>
      )}
    </>
  );

  return (
    <div
      ref={ref}
      className={styles.column}
      data-kind={kind}
      data-state={state}
      style={{ "--length": Math.max(1, Math.round(length / 1000)) } as CSSProperties}
    >
      <div className={styles.head}>
        <strong>{phaseName(segment)}</strong>
        <span>{spanLength(segment)}</span>
      </div>
      {ROWS.map(({ id }) => (
        <div key={id} className={styles.row}>
          {rows[id]}
        </div>
      ))}
    </div>
  );
}

function Mark({ action, from, to }: { action: Action; from: number; to: number }) {
  const isError = action.outcome === "error";
  return (
    <span
      className={styles.mark}
      title={action.summary}
      data-work={workOf(action.does)}
      data-error={isError}
      data-running={action.isRunning}
      style={{
        left: `${from.toFixed(2)}%`,
        width: `max(6px, calc(${(to - from).toFixed(2)}% - 3px))`,
      }}
    >
      {isError && <Icon name="failed" size={12} />}
    </span>
  );
}

function CheckBar({ result }: { result: "passed" | "failed" | "could_not_run" | null }) {
  const text = {
    passed: "Passed",
    failed: "Failed",
    could_not_run: "Didn’t finish",
    running: "Running",
  }[result ?? "running"];
  return (
    <span className={styles.check} data-result={result ?? "running"}>
      {(result === "passed" || result === "failed") && <Icon name={result} size={14} />}
      <span>{text}</span>
    </span>
  );
}

function Chip({ at, title, children }: { at: number; title?: string; children: string }) {
  return (
    <span
      className={styles.chip}
      title={title}
      style={{ "--at": `${at.toFixed(2)}%` } as CSSProperties}
    >
      {children}
    </span>
  );
}

function Ahead({ name, note, isDone = false }: { name: string; note: string; isDone?: boolean }) {
  return (
    <div className={styles.column} data-kind="ahead" data-state={isDone ? "done" : "ahead"}>
      <div className={styles.head}>
        <strong>{name}</strong>
        <span>{note}</span>
      </div>
      {ROWS.map(({ id }) => (
        <div key={id} className={styles.row} />
      ))}
    </div>
  );
}
