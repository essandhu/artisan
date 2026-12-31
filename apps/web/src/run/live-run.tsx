"use client";

import type { ApiAddresses } from "@artisan/core";
import Link from "next/link";
import { useCallback, useState, useSyncExternalStore } from "react";

import { ApiRun } from "./api-run.ts";
import styles from "./run-screen.module.css";
import { RunScreen } from "./run-screen.tsx";

type Phase = "ready" | "missing" | "unreachable" | "connecting";

const phaseOf = (run: ApiRun): Phase => {
  // Even if there was something to show before, such as when the database was reset.
  if (run.isMissing) return "missing";
  if (run.getFeed().events.length > 0) return "ready";
  return run.getFeed().isConnected ? "connecting" : "unreachable";
};

const WAITING = {
  missing: {
    title: "There’s no run here",
    detail: "The control plane doesn’t know this run. Check the address.",
  },
  unreachable: {
    title: "Can’t reach the control plane",
    detail: "It may not be running, or more than six runs may be in view. This page keeps trying.",
  },
  connecting: { title: "Connecting", detail: "Getting the run from the control plane." },
};

/** A run on the control plane, once there is something of it to show. */
export function LiveRun({ runId, api }: { runId: string; api: ApiAddresses }) {
  const [run] = useState(() => new ApiRun(runId, api));
  const subscribe = useCallback((onChange: () => void) => run.subscribe(onChange), [run]);
  const phase = useSyncExternalStore(
    subscribe,
    () => phaseOf(run),
    () => phaseOf(run),
  );
  if (phase === "ready") return <RunScreen source={run} />;

  const { title, detail } = WAITING[phase];
  return (
    <>
      <header className={styles.header}>
        <div className={styles.where}>
          <Link href="/">Artisan</Link>
        </div>
      </header>
      <main className={styles.main}>
        <div className={styles.hero}>
          <div role="status">
            <h1>{title}</h1>
            <p className={styles.detail}>{detail}</p>
          </div>
        </div>
      </main>
    </>
  );
}
