import { recordings } from "@artisan/runner";
import Link from "next/link";

import { ThemeButton } from "../ui/theme-button.tsx";
import styles from "./page.module.css";

const ABOUT: Record<keyof typeof recordings, string> = {
  succeeds: "Everything works, and it ends in a pull request.",
  fails: "A check fails, and then the agent stops early.",
  overBudget: "The run reaches its budget before the work is finished.",
  realFix: "A real agent, Claude Haiku 5.5, fixes a bug in a small app for less than a cent.",
};

export default function HomePage() {
  return (
    <>
      <header className={styles.header}>
        <strong>Artisan</strong>
        <ThemeButton />
      </header>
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
