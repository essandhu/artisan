import { recordings } from "@artisan/runner";
import type { Metadata } from "next";
import Link from "next/link";

import { SiteHeader } from "../../ui/site-header.tsx";
import styles from "./page.module.css";

const ABOUT: Record<keyof typeof recordings, string> = {
  succeeds: "Everything works, and it ends in a pull request.",
  fails: "A check fails, and then the agent stops early.",
  overBudget: "The run reaches its budget before the work is finished.",
  realFix: "A real agent, Claude Haiku 5.5, fixes a bug in a small app for less than a cent.",
};

export const metadata: Metadata = { title: "Recorded runs" };

export default function RecordingsPage() {
  return (
    <>
      <SiteHeader current="/recordings" />
      <main className={styles.main}>
        <h1>Recorded runs</h1>
        <p>Each one plays as if it were live. You can pause it, stop it or message the agent.</p>
        <ul>
          {Object.entries(recordings).map(([name, { title }]) => (
            <li key={name}>
              <Link href={`/recordings/${name}`}>{title}</Link>
              <span>{ABOUT[name as keyof typeof recordings]}</span>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
