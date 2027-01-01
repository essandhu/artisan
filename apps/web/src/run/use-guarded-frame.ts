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
 * Nobody can see what happens in the frame, and a page can hide that it was clicked. So once
 * someone uses a control here, a cover goes over the frame for as long as the page could take the
 * focus. A person who goes back to the page clicks on the cover first. If the focus goes there
 * without that or the Tab key, it was the page that took it.
 */
export function useGuardedFrame(frame: RefObject<HTMLIFrameElement | null>) {
  const [loads, setLoads] = useState(0);
  const [isCovered, setCovered] = useState(false);
  /** Shared by the listeners below and the handlers that this returns. */
  const guard = useRef<Guard>(undefined);

  useEffect(() => {
    let isInside = false;
    let isCovered = false;
    // Whether the page may have been used since it was last covered.
    let wasReachable = false;
    let uncovering: ReturnType<typeof setTimeout> | undefined;
    let tabbedAt = -Infinity;
    let last: HTMLElement | null = null;

    const setCover = (isOn: boolean) => {
      clearTimeout(uncovering);
      isCovered = isOn;
      setCovered(isOn);
    };
    const cover = () => {
      // A touch in the frame tells this page nothing, so there every use counts.
      if (isCovered || !(wasReachable || navigator.maxTouchPoints > 0)) return;
      wasReachable = false;
      setCover(true);
      uncovering = setTimeout(() => {
        setCover(false);
      }, CAN_TAKE_FOCUS_MS);
    };
    const enterFrame = () => {
      isInside = true;
      wasReachable = true;
      if (isCovered) setCover(false);
    };

    const enterControl = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || target === frame.current) return;
      isInside = false;
      last = target;
      // This is where that Tab went, so it does not explain the frame taking the focus next.
      tabbedAt = -Infinity;
      cover();
    };
    const pressKey = ({ key }: KeyboardEvent) => {
      if (key === "Tab") tabbedAt = performance.now();
      cover();
    };
    const loseFocus = () => {
      if (!frame.current || document.activeElement !== frame.current) return;
      const isFromTab = performance.now() - tabbedAt < TAB_MS;
      if (isInside || !isCovered || isFromTab || !last?.isConnected) {
        enterFrame();
        return;
      }
      // At once, because each key until then goes to the page.
      flushSync(() => {
        setLoads((count) => count + 1);
      });
      last.focus({ preventScroll: true });
    };
    guard.current = {
      reach: () => {
        wasReachable = true;
      },
      leave: () => {
        if (!isInside) cover();
      },
      enter: () => {
        enterFrame();
        frame.current?.focus({ preventScroll: true });
      },
    };
    document.addEventListener("focusin", enterControl);
    document.addEventListener("keydown", pressKey, true);
    // Before an open panel hears of it, which would close for a click in the frame.
    window.addEventListener("blur", loseFocus, true);
    return () => {
      clearTimeout(uncovering);
      document.removeEventListener("focusin", enterControl);
      document.removeEventListener("keydown", pressKey, true);
      window.removeEventListener("blur", loseFocus, true);
    };
  }, [frame]);

  return {
    /** Changes when the frame has to be made anew. */
    loads,
    /** Whether something has to lie over the frame that calls `onCoverClick`. */
    isCovered,
    onPointerEnter: () => guard.current?.reach(),
    onPointerLeave: () => guard.current?.leave(),
    onCoverClick: () => guard.current?.enter(),
  };
}

interface Guard {
  /** The pointer is over the page. */
  reach: () => void;
  /** The pointer has left the page. */
  leave: () => void;
  /** Someone clicked on the cover. */
  enter: () => void;
}
