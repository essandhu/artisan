"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { buttonClass } from "./button.ts";
import styles from "./popover.module.css";

/** A button that opens a small panel. Escape or a click elsewhere closes it. */
export function Popover(props: {
  label: ReactNode;
  title: string;
  look: "outline" | "quiet";
  children: (close: () => void) => ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const titleId = useId();
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const close = () => {
    setIsOpen(false);
  };

  useEffect(() => {
    if (!isOpen) return;
    const openedBy = opener.current;
    panel.current?.focus();
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setIsOpen(false);
    };
    // A click in the app preview is not seen here. All that shows is that its frame has the focus.
    const closeForFrame = () => {
      if (document.activeElement instanceof HTMLIFrameElement) setIsOpen(false);
    };
    window.addEventListener("blur", closeForFrame);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      window.removeEventListener("blur", closeForFrame);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      // The panel took the focus with it, unless something else already has it.
      if (document.activeElement === document.body) openedBy?.focus({ preventScroll: true });
    };
  }, [isOpen]);

  return (
    <div
      ref={root}
      className={styles.root}
      onKeyDown={(event) => {
        if (event.key === "Escape" && isOpen) close();
      }}
    >
      <button
        ref={opener}
        type="button"
        className={buttonClass(props.look)}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        onClick={() => {
          setIsOpen(!isOpen);
        }}
      >
        {props.label}
      </button>
      {isOpen && (
        <div
          ref={panel}
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={styles.panel}
        >
          <h2 id={titleId}>{props.title}</h2>
          {props.children(close)}
        </div>
      )}
    </div>
  );
}
