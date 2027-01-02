/**
 * The first Ctrl+C aborts `stop`, so that the trial ends after the part it is in. The second one, a
 * closed terminal and a plain `kill` end it at once, but only after `leave`. Without this, Node
 * would end without it, and without ending the processes of apart.ts.
 */
export function endOnSignals(stop: AbortController, leave: () => Promise<void>): void {
  // A closed terminal takes no more text, and that must not end the program before `leave` does.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  let leaving = false;
  const end = () => {
    if (leaving) return;
    leaving = true;
    stop.abort();
    void leave().finally(() => process.exit(1));
  };
  process.on("SIGHUP", end);
  process.on("SIGTERM", end);
  process.on("SIGINT", () => {
    if (stop.signal.aborted) {
      end();
      return;
    }
    console.log("\nStopping after this part. Press Ctrl+C again to leave at once.");
    stop.abort();
  });
}
