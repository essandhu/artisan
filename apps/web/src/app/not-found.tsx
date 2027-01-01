import type { Metadata } from "next";

import styles from "../run/run-screen.module.css";
import { SiteHeader } from "../ui/site-header.tsx";

export const metadata: Metadata = { title: "Nothing here" };

export default function NotFound() {
  return (
    <>
      <SiteHeader />
      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <h1>There’s nothing here</h1>
            <p className={styles.detail}>Check the address, or use one of the links at the top.</p>
          </div>
        </div>
      </main>
    </>
  );
}
