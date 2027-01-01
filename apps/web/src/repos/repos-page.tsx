"use client";

import type { ApiAddresses } from "@artisan/core";
import Link from "next/link";

import { useLoaded, WAITING } from "../api/use-loaded.ts";
import styles from "../run/run-screen.module.css";
import { readRepos } from "../start/start-api.ts";
import { lookupsInList } from "../start/start-words.ts";
import { buttonClass } from "../ui/button.ts";
import list from "../ui/list.module.css";
import { SiteHeader } from "../ui/site-header.tsx";
import { repoPath } from "./repo-path.ts";

/** Every repo that a run can start in. Each leads to its settings. */
export function ReposPage({ api }: { api: ApiAddresses }) {
  const { value: repos, isUnreachable } = useLoaded(() => readRepos(api));
  return (
    <>
      <SiteHeader current="/repos" />
      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <h1>Repos</h1>
            <p className={styles.detail}>Open one to change its settings.</p>
          </div>
          <div className={styles.controls}>
            <Link className={buttonClass("accent")} href="/repos/new">
              Add a repo
            </Link>
          </div>
        </div>
        {repos && repos.length > 0 ? (
          <ul className={list.list}>
            {repos.map((repo) => (
              <li key={repo.id}>
                <div>
                  <Link href={repoPath(repo.id)}>
                    {repo.owner}/{repo.name}
                  </Link>
                </div>
                <p>{lookupsInList(repo)}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status">
            {repos
              ? "There’s no repo to work in yet."
              : isUnreachable
                ? WAITING.unreachable
                : WAITING.connecting}
          </p>
        )}
      </main>
    </>
  );
}
