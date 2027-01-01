"use client";

import type { ApiAddresses } from "@artisan/core";
import Link from "next/link";

import { useLoaded, WAITING } from "../api/use-loaded.ts";
import styles from "../run/run-screen.module.css";
import { buttonClass } from "../ui/button.ts";
import { SiteHeader } from "../ui/site-header.tsx";
import { readRepos } from "./start-api.ts";
import { StartForm } from "./start-form.tsx";

/** Where a run starts: what to build, what to go by, and what it may spend. */
export function StartPage({ api }: { api: ApiAddresses }) {
  const { value: repos, isUnreachable } = useLoaded(() => readRepos(api));
  const [first] = repos ?? [];
  return (
    <>
      <SiteHeader current="/" />
      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <p className={styles.title}>New run</p>
            <h1>What should be built?</h1>
            <p className={styles.detail}>
              Claude writes a brief from this. Nothing is built until you approve it.
            </p>
          </div>
        </div>
        {repos && first ? (
          <StartForm api={api} repos={repos} firstRepo={first} />
        ) : (
          <>
            <p role="status">
              {repos
                ? "There’s no repo to work in yet."
                : isUnreachable
                  ? WAITING.unreachable
                  : WAITING.connecting}
            </p>
            {repos && (
              <div className={styles.choices}>
                <Link className={buttonClass("accent")} href="/repos/new">
                  Add a repo
                </Link>
              </div>
            )}
          </>
        )}
      </main>
    </>
  );
}
