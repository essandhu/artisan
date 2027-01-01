import { useEffect, useRef, type RefObject } from "react";

/**
 * Gives the focus a new place when an update takes away the control that had it. Otherwise someone
 * who uses a keyboard or a screen reader would be sent back to the top of the page.
 */
export function useKeptFocus(fallback: RefObject<HTMLElement | null>): void {
  const focused = useRef<Element | null>(null);

  useEffect(() => {
    // The page can be used before its scripts run, so something may have the focus already.
    if (document.activeElement !== document.body) focused.current = document.activeElement;
    const enter = ({ target }: FocusEvent) => {
      focused.current = target instanceof Element ? target : null;
    };
    const leave = ({ target }: FocusEvent) => {
      // Browsers may also report this for a control that is being removed, which is not leaving it.
      queueMicrotask(() => {
        if (focused.current === target && focused.current?.isConnected) focused.current = null;
      });
    };
    document.addEventListener("focusin", enter);
    document.addEventListener("focusout", leave);
    return () => {
      document.removeEventListener("focusin", enter);
      document.removeEventListener("focusout", leave);
    };
  }, []);

  // After every update, because any of them can remove a control.
  useEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    const panel = document.querySelector<HTMLElement>("[role=dialog]");
    (panel ?? fallback.current)?.focus({ preventScroll: true });
  });
}
