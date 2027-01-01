import Link from "next/link";
import type { ReactNode } from "react";

import { buttonClass } from "./button.ts";
import styles from "./site-header.module.css";
import { ThemeButton } from "./theme-button.tsx";

const PAGES = [
  { href: "/", name: "New run" },
  { href: "/runs", name: "Runs" },
  { href: "/repos", name: "Repos" },
  { href: "/recordings", name: "Recorded runs" },
] as const;

/** The top of every page, so that there is always a way to the others. */
export function SiteHeader(props: {
  /** The page that this is, if it is one of the links. */
  current?: (typeof PAGES)[number]["href"];
  /** For a page that the current link leads to, such as one of the runs. */
  isBelow?: boolean;
  /** The repo that the page is about. */
  about?: string;
  /** Where its settings are, if it has any here. */
  aboutHref?: string;
  note?: string;
  children?: ReactNode;
}) {
  return (
    <header className={styles.header}>
      <div className={styles.where}>
        <Link href="/">Artisan</Link>
        {props.about !== undefined && (
          <span>
            {props.aboutHref === undefined ? (
              props.about
            ) : (
              <Link href={props.aboutHref} className={styles.about}>
                <span>{props.about}</span>
                <span className="visually-hidden">settings</span>
              </Link>
            )}
          </span>
        )}
        {props.note !== undefined && <span className={styles.note}>{props.note}</span>}
      </div>
      <nav aria-label="Pages" className={styles.nav}>
        {PAGES.map(({ href, name }) => (
          <Link
            key={href}
            href={href}
            className={buttonClass("quiet")}
            aria-current={href !== props.current ? undefined : props.isBelow ? "true" : "page"}
          >
            {name}
          </Link>
        ))}
      </nav>
      <div className={styles.tools}>
        <ThemeButton />
        {props.children}
      </div>
    </header>
  );
}
