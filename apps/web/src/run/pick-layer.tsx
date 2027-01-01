"use client";

import type { PickAnswer, PreviewElement } from "@artisan/core";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";

import styles from "./preview.module.css";
import { usePicker } from "./use-picker.ts";
import { nameElement, placeElement } from "./words.ts";

interface Point {
  x: number;
  y: number;
}

/**
 * Lies over an app while a person picks an element of it. The app's page never gets the click or the
 * keys, so it does nothing in the app, and does not let the page take the focus.
 */
export function PickLayer(props: {
  frame: RefObject<HTMLIFrameElement | null>;
  url: string;
  isPicked: boolean;
  /** What starts the picking. */
  button: RefObject<HTMLButtonElement | null>;
  onPick: (element: PreviewElement) => void;
  onLeave: () => void;
}) {
  const { frame, url, isPicked, button, onPick, onLeave } = props;
  const picker = usePicker(frame, url);
  const layer = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<PickAnswer["found"]>(null);
  const [isSilent, setIsSilent] = useState(false);
  const isChoosing = useRef(false);
  const isBusy = () => isChoosing.current;
  /** Whether the page still has to answer, and where the pointer went in the meantime. */
  const isLooking = useRef(false);
  const next = useRef<Point>(undefined);

  const takeFocus = useEffectEvent(() => {
    // While a comment is being written, the focus belongs there.
    if (isPicked) return;
    // This also comes back by itself when the app restarts, and the person may be typing by then.
    const { activeElement } = document;
    // The headline gets the focus when this goes, and like the body it takes no keys.
    const isFree = !(activeElement instanceof HTMLElement) || activeElement.tabIndex < 0;
    if (isFree || activeElement === button.current) layer.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    takeFocus();
  }, []);

  const show = (answer: PickAnswer | null | undefined) => {
    if (answer === undefined) return;
    setIsSilent(answer === null);
    if (answer) setShown(answer.found);
  };
  /** One question at a time, so that a slow page is not asked about every place on the way. */
  const point = async (to: Point) => {
    next.current = to;
    if (isLooking.current) return;
    isLooking.current = true;
    while (next.current && !isBusy()) {
      const at = next.current;
      next.current = undefined;
      const answer = await picker.look({ at, withFile: false });
      if (!isBusy()) show(answer);
    }
    isLooking.current = false;
  };
  const choose = async (at: Point | "same") => {
    if (isChoosing.current) return;
    isChoosing.current = true;
    next.current = undefined;
    const answer = await picker.look({ at, withFile: true });
    isChoosing.current = false;
    show(answer);
    if (answer?.found) onPick(answer.found.element);
  };
  const step = async (by: 1 | -1) => {
    // What was picked stays marked while its comment is being written.
    if (isChoosing.current || isPicked) return;
    next.current = undefined;
    show(await picker.look({ at: { step: by }, withFile: false }));
  };

  const scroll = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const at = { x: event.offsetX, y: event.offsetY };
    // Some mice count in lines.
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
    picker.scroll({ ...at, byX: event.deltaX * unit, byY: event.deltaY * unit });
    if (!isPicked) void point(at);
  });
  useEffect(() => {
    const element = layer.current;
    // React's own listener could not keep this page from scrolling.
    element?.addEventListener("wheel", scroll, { passive: false });
    return () => {
      element?.removeEventListener("wheel", scroll);
    };
  }, []);

  const pressKey = (event: KeyboardEvent) => {
    const by = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (by === 1 || by === -1) void step(by);
    else if (event.key === "Enter" && shown) void choose("same");
    else if (event.key === "Escape") onLeave();
    else return;
    event.preventDefault();
  };
  const placeOf = ({ nativeEvent }: PointerEvent | React.MouseEvent): Point => ({
    x: nativeEvent.offsetX,
    y: nativeEvent.offsetY,
  });

  const { box, element } = shown ?? {};
  const place = element ? placeElement(element) : null;
  return (
    <>
      <div
        ref={layer}
        className={styles.layer}
        // It takes the arrow keys itself, which a screen reader otherwise keeps.
        role="application"
        aria-label="Pick what to comment on. Arrow keys move through the app, Enter picks, Escape stops."
        tabIndex={0}
        onPointerMove={(event) => {
          if (!isPicked) void point(placeOf(event));
        }}
        onClick={(event) => {
          void choose(placeOf(event));
        }}
        onKeyDown={pressKey}
      >
        {box && (
          <div
            className={styles.outline}
            data-picked={isPicked}
            style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
          />
        )}
      </div>
      {/* Once something is picked, its comment says what it is. */}
      {(isSilent || !isPicked) && (
        <p role="status" className={styles.pointed}>
          {isSilent
            ? "This page isn’t answering, so nothing can be picked in it right now."
            : element
              ? `${nameElement(element)}${place === null ? "" : `, ${place}`}`
              : "Click what should change, or use the arrow keys and Enter."}
        </p>
      )}
    </>
  );
}
