import type { PreviewState } from "@artisan/core";
import { useEffect, useState } from "react";

import type { RunSource } from "./source.ts";

const ASK_AGAIN_MS = 2000;
/** Asking also keeps the address alive, and finds the new one after the control plane restarts. */
const CHECK_MS = 10_000;

/** Asks for the app that this agent is changing, which also starts it. Null while not known. */
export function usePreview(source: RunSource, agentId: string | null): PreviewState | null {
  const [found, setFound] = useState<{ agentId: string; preview: PreviewState } | null>(null);
  useEffect(() => {
    if (agentId === null || !source.openPreview) return;
    let isOver = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      // What was found before stays when there is no answer, because the app may well be there.
      const preview = await source.openPreview?.().catch(() => null);
      if (isOver) return;
      if (preview) setFound({ agentId, preview });
      if (preview?.state === "none") return;
      timer = setTimeout(() => void ask(), preview?.state === "ready" ? CHECK_MS : ASK_AGAIN_MS);
    };
    void ask();
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [source, agentId]);
  return found?.agentId === agentId ? found.preview : null;
}
