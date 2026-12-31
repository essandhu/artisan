"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { buttonClass } from "../ui/button.ts";
import { Icon } from "../ui/icon.tsx";
import { Popover } from "../ui/popover.tsx";
import { Tabs } from "../ui/tabs.tsx";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import { ThemeButton } from "../ui/theme-button.tsx";
import { CommandKeys, type Ask } from "./command-keys.ts";
import { ApprovalPanel } from "./approval.tsx";
import { Activity } from "./activity.tsx";
import { Chart } from "./chart.tsx";
import { PauseAskPanel } from "./pause-ask.tsx";
import { Changes, Checks, Preview } from "./results.tsx";
import styles from "./run-screen.module.css";
import { CommandRefusedError, type RunSource } from "./source.ts";
import { UsagePanel } from "./usage.tsx";
import { buildRunView, isActive } from "./view.ts";
import { detailOf, headlineOf, pauseAskOf } from "./words.ts";

/** Sends a command, and says whether it was accepted. */
export type Send = (ask: Ask) => Promise<boolean>;

/** One run, wherever it comes from: a recording or the API. */
export function RunScreen(props: {
  source: RunSource;
  note?: string;
  actions?: ReactNode;
  /** For a screen that replaces the one with the button that was pressed. */
  takesFocus?: boolean;
}) {
  const { source, takesFocus = false } = props;
  // React subscribes again whenever it gets a different function.
  const subscribe = useCallback((onChange: () => void) => source.subscribe(onChange), [source]);
  const feed = useSyncExternalStore(
    subscribe,
    () => source.getFeed(),
    () => source.getFeed(),
  );
  const view = useMemo(() => buildRunView(feed.events, feed.texts, feed.now), [feed]);
  const [keys] = useState(() => new CommandKeys());
  const [problem, setProblem] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (takesFocus) heading.current?.focus();
  }, [takesFocus]);
  useKeptFocus(heading);

  const send: Send = async (ask) => {
    try {
      // From the newest events, because the ones on screen can be from before a wait.
      await source.send(keys.addTo(ask, source.getFeed().events));
      setProblem(null);
      return true;
    } catch (error) {
      setProblem(
        error instanceof CommandRefusedError
          ? error.message
          : "That didn’t go through. Please try again.",
      );
      return false;
    }
  };
  /** Sends each command only if the one before it was accepted. */
  const sendAll = async (...asks: Ask[]) => {
    for (const ask of asks) if (!(await send(ask))) return;
  };

  const { status, requested, pullRequest } = view;
  const headline = headlineOf(view);
  const detail = detailOf(view);
  const ask = pauseAskOf(view);
  const canStop = requested !== "stop" && status !== "stopped" && status !== "pull_request_open";

  return (
    <>
      <header className={styles.header}>
        <div className={styles.where}>
          <Link href="/">Artisan</Link>
          <span>{view.repoId}</span>
          {props.note !== undefined && <span className={styles.note}>{props.note}</span>}
        </div>
        <div className={styles.tools}>
          {props.actions}
          <ThemeButton />
          <Popover label="Usage" title="Usage for this run" look="quiet">
            {() => <UsagePanel view={view} send={send} />}
          </Popover>
        </div>
      </header>

      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <p className={styles.title}>{view.title}</p>
            <h1 ref={heading} tabIndex={-1}>
              {headline}
            </h1>
            <p className={styles.detail} data-live={detail.isLive}>
              {detail.isCode ? <code>{detail.text}</code> : detail.text}
            </p>
          </div>
          <div className={styles.controls}>
            {isActive(status) && !requested && (
              <button
                type="button"
                className={buttonClass("outline")}
                onClick={() => {
                  void send({ type: "pause" });
                }}
              >
                <Icon name="pause" />
                Pause
              </button>
            )}
            {canStop && (
              <Popover
                label={
                  <>
                    <Icon name="stop" />
                    Stop
                  </>
                }
                title="Stop this run?"
                look="outline"
              >
                {(close) => (
                  <>
                    <p className={styles.quiet}>
                      A stopped run can’t be resumed.
                      {isActive(status) && " Pause it if you may want to continue."}
                    </p>
                    <div className={styles.choices}>
                      <button
                        type="button"
                        className={buttonClass("danger")}
                        onClick={() => {
                          close();
                          void send({ type: "stop" });
                        }}
                      >
                        Stop run
                      </button>
                      <button type="button" className={buttonClass("outline")} onClick={close}>
                        Keep going
                      </button>
                    </div>
                  </>
                )}
              </Popover>
            )}
            {pullRequest && (
              <a className={buttonClass("accent")} href={pullRequest.url} rel="noreferrer">
                <Icon name="pullRequest" />
                Review on GitHub
              </a>
            )}
          </div>
        </div>

        <p role="status" className="visually-hidden">
          {headline}
        </p>
        <div role="alert" className={styles.problem}>
          {problem}
        </div>

        <p aria-live="polite" className={styles.connection}>
          {!feed.isConnected &&
            "Not connected right now, so this may be out of date. The page will catch up by itself."}
        </p>

        {status === "awaiting_approval" && source.takesApproval && (
          <ApprovalPanel view={view} send={send} />
        )}
        {/* A new pause gets a new form, with limits worked out for it. */}
        {ask && (
          <PauseAskPanel key={view.segments.at(-1)?.id} ask={ask} view={view} send={sendAll} />
        )}
        <Chart view={view} />
        <div className={styles.columns}>
          <Activity view={view} send={send} />
          <section aria-label="Results" className={styles.results}>
            <Tabs
              label="Results"
              // Until task 14 there is no preview to open on.
              first="changes"
              tabs={[
                { id: "preview", label: "Preview", content: <Preview /> },
                {
                  id: "changes",
                  label: `Changes ${String(view.files.length)}`,
                  content: <Changes files={view.files} />,
                },
                { id: "checks", label: "Checks", content: <Checks view={view} /> },
              ]}
            />
          </section>
        </div>
      </main>
    </>
  );
}
