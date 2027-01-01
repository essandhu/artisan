import { pickAnswerSchema, type PickAnswer, type PickRequest } from "@artisan/core";
import { useEffect, useMemo, useRef, type RefObject } from "react";

import { newKey } from "./new-key.ts";

/** How long the page gets to answer. Finding a file takes it up to two seconds. */
const ANSWER_MS = 4000;

type Look = Omit<Extract<PickRequest, { type: "artisan-pick" }>, "type" | "id">;

export interface Picker {
  /** Asks what is there. Null when the page does not answer, and nothing when a newer question took its place. */
  look(ask: Look): Promise<PickAnswer | null | undefined>;
  scroll(move: { x: number; y: number; byX: number; byY: number }): void;
}

/**
 * Talks to the script that the preview gate adds to an app's page. The page can read and answer all
 * of it, because an agent wrote that page and the script is in it. So nothing that a person wrote
 * goes there, and an answer counts only if it is from the page, in the right form, and to the last
 * question.
 */
export function usePicker(frame: RefObject<HTMLIFrameElement | null>, url: string): Picker {
  const waiting = useRef<{ id: string; settle: (answer: PickAnswer | null | undefined) => void }>(
    undefined,
  );

  useEffect(() => {
    const hear = ({ data, source, origin }: MessageEvent<unknown>) => {
      if (!waiting.current || !frame.current) return;
      if (source !== frame.current.contentWindow || origin !== new URL(url).origin) return;
      const answer = pickAnswerSchema.safeParse(data).data;
      if (answer?.id === waiting.current.id) waiting.current.settle(answer);
    };
    window.addEventListener("message", hear);
    return () => {
      window.removeEventListener("message", hear);
      waiting.current?.settle(undefined);
    };
  }, [frame, url]);

  return useMemo(() => {
    const send = (request: PickRequest) => {
      // The address keeps this from any other page that the frame could show.
      frame.current?.contentWindow?.postMessage(request, new URL(url).origin);
    };
    return {
      look: (ask) =>
        new Promise((resolve) => {
          waiting.current?.settle(undefined);
          const id = newKey();
          const timer = setTimeout(() => {
            settle(null);
          }, ANSWER_MS);
          const settle = (answer: PickAnswer | null | undefined) => {
            clearTimeout(timer);
            if (waiting.current?.id === id) waiting.current = undefined;
            resolve(answer);
          };
          waiting.current = { id, settle };
          send({ type: "artisan-pick", id, ...ask });
        }),
      scroll: (move) => {
        send({ type: "artisan-scroll", ...move });
      },
    };
  }, [frame, url]);
}
