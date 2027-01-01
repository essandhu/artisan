"use client";

import type { PreviewElement, PreviewState } from "@artisan/core";
import { useRef, type ReactNode, type RefObject } from "react";

import { buttonClass } from "../ui/button.ts";
import { Icon } from "../ui/icon.tsx";
import { PickLayer } from "./pick-layer.tsx";
import styles from "./preview.module.css";
import { useGuardedFrame } from "./use-guarded-frame.ts";

export interface PreviewSize {
  isPhone: boolean;
  isFull: boolean;
}

/** The first version of Chromium that keeps to the gate's `Connection-Allowlist`. */
const LEAST_CHROMIUM = 152;

/**
 * Whether this browser keeps the page of an app from sending data to other servers. Only a client
 * can tell. Others than Chromium do not say which version they are here, and do not have the rule.
 */
export function canKeepIn(): boolean {
  const { userAgentData } = navigator as Navigator & {
    userAgentData?: { brands: { brand: string; version: string }[] };
  };
  const chromium = userAgentData?.brands.find(({ brand }) => brand === "Chromium");
  return Number(chromium?.version) >= LEAST_CHROMIUM;
}

/**
 * The app that the agent is changing. An agent wrote this page, so it is on another site than this
 * one, and may not open windows, leave its frame or start downloads.
 */
export function Preview(props: {
  preview: PreviewState | null;
  empty: string;
  isPhone: boolean;
  /** Given while a person picks an element to comment on. */
  pick: Pick | null;
}) {
  const { preview, empty, ...rest } = props;
  if (preview?.state !== "ready") return <p className={styles.empty}>{wordsFor(preview, empty)}</p>;
  if (!canKeepIn()) {
    return (
      <p className={styles.empty}>
        The preview needs Chrome or Edge 152 or later. Other browsers can’t keep the app’s page from
        sending data to other servers.
      </p>
    );
  }
  return <App url={preview.url} {...rest} />;
}

interface Pick {
  isPicked: boolean;
  button: RefObject<HTMLButtonElement | null>;
  onPick: (element: PreviewElement) => void;
  onLeave: () => void;
}

function App({ url, isPhone, pick }: { url: string; isPhone: boolean; pick: Pick | null }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const { loads, isCovered, onPointerEnter, onPointerLeave, onCoverClick } = useGuardedFrame(frame);
  return (
    <div className={styles.stage}>
      <div className={styles.screen} data-phone={isPhone}>
        <iframe
          key={loads}
          ref={frame}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          title="App preview"
          src={url}
          className={styles.frame}
          // The Tab key would lead past the layer and into the page.
          tabIndex={pick ? -1 : undefined}
          // Its own origin, which is not ours, because development servers do not work without one.
          sandbox="allow-scripts allow-same-origin allow-forms"
          referrerPolicy="no-referrer"
        />
        {/* Only for the pointer, because the Tab key goes past it into the frame. */}
        {isCovered && <div className={styles.cover} aria-hidden onClick={onCoverClick} />}
        {/* A page that was loaded again has nothing marked in it. */}
        {pick && <PickLayer key={loads} frame={frame} url={url} {...pick} />}
      </div>
    </div>
  );
}

export function PreviewTools(props: {
  size: PreviewSize;
  onChange: (size: PreviewSize) => void;
  /** More tools, before these. */
  children?: ReactNode;
}) {
  const { size, onChange } = props;
  return (
    <div className={styles.tools} data-full={size.isFull}>
      {props.children}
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
