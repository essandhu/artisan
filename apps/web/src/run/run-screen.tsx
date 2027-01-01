"use client";

import type { PreviewElement } from "@artisan/core";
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
import { CommentForm } from "./comment.tsx";
import { PauseAskPanel } from "./pause-ask.tsx";
import { canKeepIn, Preview, PreviewTools } from "./preview.tsx";
import { Changes, Checks } from "./results.tsx";
import styles from "./run-screen.module.css";
import { CommandRefusedError, type RunSource } from "./source.ts";
import { UsagePanel } from "./usage.tsx";
import { usePreview } from "./use-preview.ts";
import { buildRunView, isActive, messagingOf, workingAgent } from "./view.ts";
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

  const preview = usePreview(source, workingAgent(view));
  // Once there was one, the run stays on that tab, also between two agents.
  const [hadPreview, setHadPreview] = useState(false);
  const isPreviewed = preview !== null && preview.state !== "none" && preview.state !== "off";
  if (!hadPreview && isPreviewed && canKeepIn()) {
    setHadPreview(true);
  }
  const [chosenTab, setChosenTab] = useState<string | null>(null);
  const tab = chosenTab ?? (hadPreview ? "preview" : "changes");
  const [size, setSize] = useState({ isPhone: false, isFull: false });
  const isPreviewShown = tab === "preview" && preview?.state === "ready" && canKeepIn();
  const isFull = isPreviewShown && size.isFull;

  const messaging = messagingOf(view);
  // The app that it goes for, because the next agent's app is another one.
  const [pickingIn, setPickingIn] = useState<string | null>(null);
  const isPicking = preview?.state === "ready" && preview.url === pickingIn && messaging !== "over";
  // Kept here, so that a comment outlives the app that it is about.
  const [picked, setPicked] = useState<{ element: PreviewElement; time: number } | null>(null);
  const [comment, setComment] = useState("");
  const commentButton = useRef<HTMLButtonElement>(null);
  const leavePicking = (hasFocus = true) => {
    // First, because what has the focus now is about to go.
    if (hasFocus) commentButton.current?.focus();
    setPickingIn(null);
    setPicked(null);
  };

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

      <main className={styles.main} data-full={isFull}>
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
        {/* Hidden and not removed, so that a half-written message is still there afterwards. */}
        <div hidden={isFull}>
          <Chart view={view} />
        </div>
        <div className={styles.columns} data-preview={hadPreview}>
          <div hidden={isFull}>
            <Activity view={view} send={send} />
          </div>
          <section aria-label="Results" className={styles.results}>
            <Tabs
              label="Results"
              selected={tab}
              onSelect={setChosenTab}
              tools={
                isPreviewShown && (
                  <PreviewTools size={size} onChange={setSize}>
                    {messaging !== "over" && (
                      <button
                        ref={commentButton}
                        type="button"
                        className={buttonClass("quiet")}
                        data-wide
                        aria-pressed={isPicking}
                        onClick={() => {
                          if (isPicking) leavePicking();
                          else {
                            // One from an earlier app is not in this one. Its words are kept.
                            setPicked(null);
                            setPickingIn(preview.url);
                          }
                        }}
                      >
                        <Icon name="comment" />
                        Comment
                      </button>
                    )}
                  </PreviewTools>
                )
              }
              tabs={[
                {
                  id: "preview",
                  label: "Preview",
                  content: (
                    <>
                      <Preview
                        pick={
                          isPicking
                            ? {
                                isPicked: picked !== null,
                                button: commentButton,
                                onPick: (element) => {
                                  setPicked({ element, time: Date.now() });
                                },
                                onLeave: leavePicking,
                              }
                            : null
                        }
                        preview={preview}
                        isPhone={size.isPhone}
                        empty={
                          source.openPreview
                            ? "The app shows here while an agent is working on it."
                            : "A recorded run has no preview."
                        }
                      />
                      {picked && messaging !== "over" && (
                        <CommentForm
                          key={JSON.stringify(picked.element)}
                          element={picked.element}
                          pickedAt={picked.time}
                          canSend={messaging === "open"}
                          text={comment}
                          setText={setComment}
                          send={send}
                          onClose={leavePicking}
                        />
                      )}
                    </>
                  ),
                },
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
