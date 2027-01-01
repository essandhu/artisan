import { useEffect, useState } from "react";

import { CommandRefusedError, type BriefVersion, type RunSource } from "./source.ts";

const RETRY_MS = 2000;

export interface ShownBrief {
  /** Null until it is loaded. */
  found: BriefVersion | null;
  /** Why it is not shown, or not the newest one. */
  problem: string | null;
  /** Loads it again, and gives what is there now. */
  refresh: () => Promise<BriefVersion | null>;
}

/** Keeps the brief at least as new as `version`, which the run's events name. */
export function useBrief(source: RunSource, version: number | null): ShownBrief {
  const [found, setFound] = useState<BriefVersion | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // Answers can arrive in another order than they were asked for.
  const keep = (next: BriefVersion) => {
    setFound((now) => (now && now.version > next.version ? now : next));
    setProblem(null);
  };

  const isOld = version !== null && (found === null || found.version < version);
  useEffect(() => {
    if (!isOld || !source.readBrief) return;
    let isLeft = false;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const next = await source.readBrief?.();
        if (next && !isLeft) keep(next);
      } catch (error) {
        if (isLeft) return;
        if (error instanceof CommandRefusedError) {
          setProblem(error.message);
          return;
        }
        setProblem("The brief can’t be loaded right now. This page keeps trying.");
        waiting = setTimeout(() => void load(), RETRY_MS);
      }
    };
    void load();
    return () => {
      isLeft = true;
      clearTimeout(waiting);
    };
  }, [source, isOld, version]);

  return {
    found,
    problem,
    refresh: async () => {
      const next = (await source.readBrief?.()) ?? null;
      if (next) keep(next);
      return next;
    },
  };
}
