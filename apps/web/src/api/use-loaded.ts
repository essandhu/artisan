import { useEffect, useRef, useState } from "react";

const RETRY_MS = 3000;

export interface Loaded<T> {
  /** Null until it is there. Later, the last that was read. */
  value: T | null;
  /** Whether the last try failed. It is tried again by itself. */
  isUnreachable: boolean;
}

/**
 * Reads something from the control plane, and reads it again until that works. With `everyMs` it
 * then goes on, for as long as someone can see the page. `what` names what is read: a new one is
 * read at once.
 */
export function useLoaded<T>(
  load: () => Promise<T>,
  { what = "", everyMs }: { what?: string; everyMs?: number } = {},
): Loaded<T> {
  const [loaded, setLoaded] = useState<Loaded<T>>({ value: null, isUnreachable: false });
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });

  useEffect(() => {
    let isLeft = false;
    let isReading = false;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const readNow = async () => {
      clearTimeout(waiting);
      if (isReading) return;
      isReading = true;
      let next: number | undefined;
      try {
        const value = await latest.current();
        if (!isLeft) setLoaded({ value, isUnreachable: false });
        next = everyMs;
      } catch {
        if (!isLeft) setLoaded((now) => ({ ...now, isUnreachable: true }));
        next = RETRY_MS;
      }
      isReading = false;
      if (isLeft || next === undefined || document.visibilityState === "hidden") return;
      waiting = setTimeout(() => void readNow(), next);
    };
    const readIfSeen = () => {
      if (document.visibilityState !== "hidden") void readNow();
    };
    void readNow();
    // Without this, a page that nobody looked at would stay as it was.
    document.addEventListener("visibilitychange", readIfSeen);
    return () => {
      isLeft = true;
      clearTimeout(waiting);
      document.removeEventListener("visibilitychange", readIfSeen);
    };
  }, [what, everyMs]);
  return loaded;
}

export const WAITING = {
  connecting: "Connecting to the control plane.",
  unreachable: "Can’t reach the control plane. It may not be running. This page keeps trying.",
};
