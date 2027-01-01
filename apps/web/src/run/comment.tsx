"use client";

import type { PreviewElement } from "@artisan/core";
import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";

import { buttonClass } from "../ui/button.ts";
import styles from "./comment.module.css";
import { ElementNote } from "./element-note.tsx";
import { MessageForm } from "./message-form.tsx";
import type { Send } from "./run-screen.tsx";

/** Where a person writes what should change about the element that they picked. */
export function CommentForm(props: {
  element: PreviewElement;
  canSend: boolean;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  send: Send;
  onClose: () => void;
}) {
  const { element, onClose, ...form } = props;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector("textarea")?.focus();
  }, []);
  return (
    <div
      ref={box}
      className={styles.comment}
      onKeyDown={({ key, nativeEvent }) => {
        if (key === "Escape" && !nativeEvent.isComposing) onClose();
      }}
    >
      <ElementNote element={element} />
      {element.file === undefined && (
        <p className={styles.quiet}>
          The app doesn’t say which file this is in, so the agent has to find it.
        </p>
      )}
      <MessageForm
        label="Comment on this"
        placeholder="Say what should change"
        element={element}
        onSent={() => {
          // Something else may have been picked while this was being sent.
          if (box.current) onClose();
        }}
        {...form}
      >
        <button type="button" className={buttonClass("outline")} onClick={onClose}>
          Cancel
        </button>
      </MessageForm>
    </div>
  );
}
