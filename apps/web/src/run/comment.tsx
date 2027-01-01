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
  /** Changes with each pick, also of the same element. */
  pickedAt: number;
  canSend: boolean;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  send: Send;
  /** `hasFocus` is false when the person has gone on to something else. */
  onClose: (hasFocus?: boolean) => void;
}) {
  const { element, pickedAt, onClose, ...form } = props;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // It can start with words that were written about another element.
    const field = box.current?.querySelector("textarea");
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);
  useEffect(() => {
    box.current?.querySelector("textarea")?.focus();
  }, [pickedAt]);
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
          if (box.current) onClose(box.current.contains(document.activeElement));
        }}
        {...form}
      >
        <button
          type="button"
          className={buttonClass("outline")}
          onClick={() => {
            onClose();
          }}
        >
          Cancel
        </button>
      </MessageForm>
    </div>
  );
}
