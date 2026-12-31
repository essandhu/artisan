import type { PreviewState } from "@artisan/core";

import { buttonClass } from "../ui/button.ts";
import { Icon } from "../ui/icon.tsx";
import styles from "./preview.module.css";

export interface PreviewSize {
  isPhone: boolean;
  isFull: boolean;
}

/**
 * The app that the agent is changing. An agent wrote this page, so it is on another site than this
 * one, and may not open windows, leave its frame or start downloads.
 */
export function Preview(props: { preview: PreviewState | null; empty: string; isPhone: boolean }) {
  const { preview, empty, isPhone } = props;
  if (preview?.state !== "ready") return <p className={styles.empty}>{wordsFor(preview, empty)}</p>;
  return (
    <div className={styles.stage}>
      <iframe
        title="App preview"
        src={preview.url}
        className={styles.frame}
        data-phone={isPhone}
        // Its own origin, which is not ours, because development servers do not work without one.
        sandbox="allow-scripts allow-same-origin allow-forms"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}

export function PreviewTools(props: { size: PreviewSize; onChange: (size: PreviewSize) => void }) {
  const { size, onChange } = props;
  return (
    <div className={styles.tools} data-full={size.isFull}>
      <button
        type="button"
        className={buttonClass("quiet")}
        aria-label="Phone width"
        title="Phone width"
        aria-pressed={size.isPhone}
        onClick={() => {
          onChange({ ...size, isPhone: !size.isPhone });
        }}
      >
        <Icon name="phone" />
      </button>
      <button
        type="button"
        className={buttonClass("quiet")}
        aria-label={size.isFull ? "Leave full size" : "Full size"}
        title={size.isFull ? "Leave full size" : "Full size"}
        onClick={() => {
          onChange({ ...size, isFull: !size.isFull });
        }}
      >
        <Icon name="fullSize" />
      </button>
    </div>
  );
}

function wordsFor(preview: PreviewState | null, empty: string): string {
  switch (preview?.state) {
    case "none":
      return "There’s no preview, because this repo’s settings don’t say how to start its app.";
    case "starting":
      return "Starting the app. It will show here as soon as it answers.";
    case "failed":
      return "The app stopped or couldn’t start. Artisan keeps trying, so it will show here once it runs.";
    default:
      return empty;
  }
}
