import { useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

/** Browsers let a page take the focus for about five seconds after someone used it. */
const CAN_TAKE_FOCUS_MS = 6000;
/** How soon after pressing Tab the focus can arrive in the frame. */
const TAB_MS = 500;

/**
 * Keeps the page in a frame from taking the focus while someone types here. When it does, it is
 * loaded again and the focus goes back, because a page that is only hidden still gets the keys.
 *
 * Nobody can see what happens in the frame, so this goes by the pointer and the Tab key to tell a
 * person who goes there from a page that takes the focus by itself.
 */
export function useGuardedFrame(frame: RefObject<HTMLIFrameElement | null>) {
  const [loads, setLoads] = useState(0);
  const wasEntered = useRef(false);

  useEffect(() => {
    let isInside = false;
    let leftAt = -Infinity;
    let tabbedAt = -Infinity;
    let last: HTMLElement | null = null;

    const enterControl = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || target === frame.current) return;
      if (isInside) leftAt = performance.now();
      isInside = false;
      last = target;
      wasEntered.current = false;
      // This is where that Tab went, so it does not explain the frame taking the focus next.
      tabbedAt = -Infinity;
    };
    const pressKey = ({ key }: KeyboardEvent) => {
      if (key === "Tab") tabbedAt = performance.now();
    };
    const loseFocus = () => {
      if (!frame.current || document.activeElement !== frame.current) return;
      const now = performance.now();
      const isWanted = wasEntered.current || now - tabbedAt < TAB_MS;
      if (isInside || isWanted || !last?.isConnected || now - leftAt > CAN_TAKE_FOCUS_MS) {
        isInside = true;
        return;
      }
      // At once, because each key until then goes to the page.
      flushSync(() => {
        setLoads((count) => count + 1);
      });
      last.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", enterControl);
    document.addEventListener("keydown", pressKey, true);
    // Before an open panel hears of it, which would close for a click in the frame.
    window.addEventListener("blur", loseFocus, true);
    return () => {
      document.removeEventListener("focusin", enterControl);
      document.removeEventListener("keydown", pressKey, true);
      window.removeEventListener("blur", loseFocus, true);
    };
  }, [frame]);

  return {
    /** Changes when the frame has to be made anew. */
    loads,
    onPointerEnter: () => {
      wasEntered.current = true;
    },
    onPointerLeave: () => {
      wasEntered.current = false;
    },
  };
}
