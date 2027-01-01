"use client";

import type { ApiAddresses, RepoSummary } from "@artisan/core";
import { useEffect, useState } from "react";

import styles from "../run/run-screen.module.css";
import { SiteHeader } from "../ui/site-header.tsx";
import { readRepos } from "./start-api.ts";
import { StartForm } from "./start-form.tsx";

const RETRY_MS = 3000;

/** Where a run starts: what to build, what to go by, and what it may spend. */
export function StartPage({ api }: { api: ApiAddresses }) {
  const [repos, setRepos] = useState<RepoSummary[] | null>(null);
  const [isUnreachable, setIsUnreachable] = useState(false);

  useEffect(() => {
    let isLeft = false;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const found = await readRepos(api);
        if (!isLeft) setRepos(found);
      } catch {
        if (isLeft) return;
        setIsUnreachable(true);
        waiting = setTimeout(() => void load(), RETRY_MS);
      }
    };
    void load();
    return () => {
      isLeft = true;
      clearTimeout(waiting);
    };
  }, [api]);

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
          <p role="status">
            {repos
              ? "There’s no repo to work in yet. One has to be added to the control plane first."
              : isUnreachable
                ? "Can’t reach the control plane. It may not be running. This page keeps trying."
                : "Connecting to the control plane."}
          </p>
        )}
      </main>
    </>
  );
}
