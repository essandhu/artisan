"use client";

import { MAX_MESSAGE, type PreviewElement } from "@artisan/core";
import { useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";

import { buttonClass } from "../ui/button.ts";
import styles from "./message-form.module.css";
import { newKey } from "./new-key.ts";
import type { Send } from "./run-screen.tsx";
import { tooLong } from "./words.ts";

export function MessageForm(props: {
  label: string;
  placeholder: string;
  canSend: boolean;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  send: Send;
  /** What the message is about. */
  element?: PreviewElement;
  /** Called once a message is accepted, unless more was typed in the meantime. */
  onSent?: () => void;
  /** More buttons, after the one that sends. */
  children?: ReactNode;
}) {
  const { canSend, text, setText, send, element, onSent } = props;
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [isSending, setIsSending] = useState(false);
  /** Whether it was tried while it was too long. The words then count down until they fit. */
  const [isRefused, setIsRefused] = useState(false);
  const problem = tooLong("The message", text.trim(), MAX_MESSAGE);
  /** Kept until the message is accepted, so that trying again cannot send it twice. */
  const messageId = useRef<string | null>(null);

  const submit = async () => {
    const message = text.trim();
    if (message === "" || isSending || !canSend) return;
    setIsRefused(problem !== null);
    if (problem !== null) {
      field.current?.focus();
      return;
    }
    setIsSending(true);
    messageId.current ??= newKey();
    const isSent = await send({
      ...{ type: "steer", messageId: messageId.current, text: message },
      ...(element && { element }),
    });
    setIsSending(false);
    if (!isSent) return;
    messageId.current = null;
    // More may have been typed since, and only what was sent may go.
    const restOf = (now: string) =>
      now.startsWith(text) ? now.slice(text.length).trimStart() : now;
    const isAllSent = restOf(field.current?.value ?? "") === "";
    setText(restOf);
    if (isAllSent) onSent?.();
  };

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={`${id}-text`}>{props.label}</label>
      {!canSend && <p id={`${id}-note`}>You can send this if the work goes back to the agent.</p>}
      <div className={styles.row}>
        <textarea
          ref={field}
          id={`${id}-text`}
          rows={1}
          placeholder={props.placeholder}
          value={text}
          aria-invalid={isRefused && problem !== null}
          aria-describedby={`${id}-problem${canSend ? "" : ` ${id}-note`}`}
          onChange={(event) => {
            setText(event.target.value);
            // Different words are a different message.
            messageId.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit();
          }}
        />
        <button type="submit" className={buttonClass("accent")} disabled={!canSend}>
          Send
        </button>
        {props.children}
      </div>
      <p id={`${id}-problem`} role="alert" className={styles.problem}>
        {isRefused && problem}
      </p>
    </form>
  );
}
