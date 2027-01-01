"use client";

import type { ApiAddresses, RunSummary } from "@artisan/core";
import Link from "next/link";
import { useRef, useState } from "react";

import { useLoaded, WAITING } from "../api/use-loaded.ts";
import styles from "../run/run-screen.module.css";
import { formatMoney, stateOf } from "../run/words.ts";
import rows from "../start/start-form.module.css";
import { buttonClass } from "../ui/button.ts";
import list from "../ui/list.module.css";
import { SiteHeader } from "../ui/site-header.tsx";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import { MonthLimit } from "./month-limit.tsx";
import { readRuns } from "./runs-api.ts";

const PAGE = 50;
const REFRESH_MS = 5000;

const formatDay = (at: string): string =>
  new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
/** Nothing happens in it until someone does something. */
const waits = ({ status, requested }: RunSummary): boolean =>
  requested === null && (status === "awaiting_approval" || status === "paused");

/** Every run, and what all of them together may spend. */
export function RunsPage({ api }: { api: ApiAddresses }) {
  const [count, setCount] = useState(PAGE);
  const { value: found, isUnreachable } = useLoaded(() => readRuns(api, count), {
    ...{ what: String(count), everyMs: REFRESH_MS },
  });
  const heading = useRef<HTMLHeadingElement>(null);
  useKeptFocus(heading);
  return (
    <>
      <SiteHeader current="/runs" />
      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <h1 ref={heading} tabIndex={-1}>
              Runs
            </h1>
            <p className={styles.detail}>The newest is first. This page keeps itself up to date.</p>
          </div>
          <div className={styles.controls}>
            <Link className={buttonClass("accent")} href="/">
              New run
            </Link>
          </div>
        </div>
        <p role="status" className={styles.connection}>
          {found &&
            isUnreachable &&
            "Not connected right now, so this may be out of date. The page will catch up by itself."}
        </p>
        {found && <MonthLimit api={api} />}
        {found && found.runs.length > 0 ? (
          <section aria-labelledby="all-runs" className={rows.section}>
            <h2 id="all-runs">All runs</h2>
            <ul className={list.list}>
              {found.runs.map((run) => (
                <li key={run.id}>
                  <div>
                    <Link href={`/runs/${run.id}`}>{run.title}</Link>
                    <p>
                      {run.repo}, started {formatDay(run.createdAt)}, spent{" "}
                      {formatMoney(run.spentMicroUsd)} of {formatMoney(run.limitMicroUsd)}
                    </p>
                  </div>
                  <p data-waits={waits(run)}>{stateOf(run)}</p>
                </li>
              ))}
            </ul>
            {found.hasMore && (
              <div className={rows.actions}>
                <button
                  type="button"
                  className={buttonClass("outline")}
                  onClick={() => {
                    setCount(found.runs.length + PAGE);
                  }}
                >
                  Show older runs
                </button>
              </div>
            )}
          </section>
        ) : (
          <p role="status">
            {found
              ? "No run has started yet."
              : isUnreachable
                ? WAITING.unreachable
                : WAITING.connecting}
          </p>
        )}
      </main>
    </>
  );
}
